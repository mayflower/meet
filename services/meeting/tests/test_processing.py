import uuid
import wave
from datetime import UTC, datetime, timedelta
from pathlib import Path

from sqlalchemy import select
from sqlalchemy.orm import Session
from test_ingest import authenticate, begin, frame, source
from test_recordings import API

from meet.finalization import finalize_processing
from meet.models import AsrJob, Attempt, AudioChunk, AudioStream
from meet.processing import read_pcm, segmentation_pass, timeline
from meet.settings import get_settings

FIXTURES = Path(__file__).resolve().parents[3] / "worker/test/fixtures"


def test_corrupt_object_does_not_rollback_healthy_meeting_and_failure_is_exported(
    client, database, storage
):
    identities = []
    for _ in range(2):
        attempt, credential, identity = source(client, key=str(uuid.uuid4()))
        identities.append(identity)
        pcm = audio("german-a.wav")
        with client.websocket_connect(f"/v1/attempts/{attempt}/audio") as socket:
            authenticate(socket, credential)
            socket.send_json(begin(identity))
            assert socket.receive_json()["type"] == "ack"
            send_pcm(socket, identity, pcm, 0, 0)
            socket.send_json(
                {
                    "type": "end",
                    "id": begin(identity)["id"] + "/end",
                    "stream_id": identity["stream_id"],
                    "epoch": identity["epoch"],
                    "final_sample": len(pcm) // 2,
                    "last_sequence": 0,
                }
            )
            assert socket.receive_json()["type"] == "ack"
        owner = {"Authorization": "Bearer " + credential, "X-Worker-ID": "fixture-worker"}
        assert (
            client.post(
                f"/v1/attempts/{attempt}/status",
                headers=owner,
                json={"participation": "ended", "reason": "fixture_done"},
            ).status_code
            == 200
        )
    with Session(database) as db:
        damaged = db.scalar(
            select(AudioStream).where(
                AudioStream.stream_id == uuid.UUID(identities[0]["stream_id"])
            )
        )
        chunk = db.scalar(select(AudioChunk).where(AudioChunk.stream_id == damaged.id))
        damaged_id, chunk_id, key = damaged.id, chunk.id, chunk.object_key
    # Corrupt a real stored object, rather than replacing the storage read with a mock.
    storage.client.put_object(Bucket=storage.bucket, Key=key, Body=b"invalid PCM object")
    segmentation_pass(database)
    with Session(database) as db:
        assert db.get(AudioChunk, chunk_id).read_failures == 1
        assert db.get(AudioStream, damaged_id).scan_sample == 0
        healthy = db.scalar(select(AudioStream).where(AudioStream.id != damaged_id))
        assert healthy.scan_complete
        assert db.scalars(select(AsrJob).where(AsrJob.stream_id == healthy.id)).all()
    for _ in range(2):
        with Session(database) as db:
            db.get(AudioStream, damaged_id).scan_retry_at = datetime.now(UTC) - timedelta(seconds=1)
            db.commit()
        segmentation_pass(database)
    segmentation_pass(database)
    with Session(database) as db:
        assert db.get(AudioChunk, chunk_id).processing_error == "audio_integrity_failure"
        assert db.get(AudioStream, damaged_id).scan_complete
    finalize_processing(database)
    data = client.get(
        f"/v1/recordings/{identities[0]['meeting_id']}/exports/json", headers=API
    ).json()
    assert data["quality"]["unprocessed_audio"] is True
    assert data["quality"]["streams"][0]["unprocessed_ranges"] == [
        {"start_sample": 0, "end_sample": len(pcm) // 2, "reason": "audio_integrity_failure"}
    ]
    assert not data["quality"]["has_audio_gaps"]  # Received bytes failed processing, not transport.


def audio(name):
    with wave.open(str(FIXTURES / name), "rb") as fixture:
        assert (fixture.getnchannels(), fixture.getframerate(), fixture.getsampwidth()) == (
            1,
            16000,
            2,
        )
        return fixture.readframes(fixture.getnframes())


def send_pcm(socket, identity, pcm, sequence, start):
    metadata = {
        **identity,
        "sequence": sequence,
        "start_sample": start,
        "sample_count": len(pcm) // 2,
    }
    socket.send_bytes(frame(metadata, pcm))
    assert socket.receive_json()["type"] == "ack"


def test_quality_preserves_replay_window_missing_eos_and_empty_sources(client, database, storage):
    attempt, credential, identity = source(client)
    empty = {**identity, "stream_id": str(uuid.uuid4()), "epoch": str(uuid.uuid4())}
    unknown = {
        **identity,
        "stream_id": str(uuid.uuid4()),
        "epoch": str(uuid.uuid4()),
        "provider_source_id": "fixture:unknown",
        "speaker_id": None,
        "attribution_unknown": True,
    }
    gap = {
        "type": "gap",
        "id": begin(identity)["id"] + "/possible",
        "stream_id": identity["stream_id"],
        "epoch": identity["epoch"],
        "sequence": 1,
        "start_sample": 100,
        "sample_count": 100,
        "reason": "worker_buffer_limit",
    }
    closing = {
        "type": "end",
        "id": begin(identity)["id"] + "/end",
        "stream_id": identity["stream_id"],
        "epoch": identity["epoch"],
        "final_sample": 400,
        "last_sequence": 3,
    }
    with client.websocket_connect(f"/v1/attempts/{attempt}/audio") as socket:
        authenticate(socket, credential)
        for metadata in (identity, empty, unknown):
            socket.send_json(begin(metadata))
            assert socket.receive_json()["type"] == "ack"
        send_pcm(socket, identity, b"\0\0" * 100, 0, 0)
        send_pcm(socket, identity, b"\0\0" * 100, 2, 200)
        send_pcm(socket, unknown, b"\0\0" * 50, 0, 0)
        for control in (
            {**gap, "id": gap["id"] + "/stored", "sequence": 0, "start_sample": 0},
            gap,
            closing,
            {
                **closing,
                "id": begin(empty)["id"] + "/end",
                "stream_id": empty["stream_id"],
                "epoch": empty["epoch"],
                "final_sample": 0,
                "last_sequence": -1,
            },
        ):
            socket.send_json(control)
            assert socket.receive_json() == {"type": "ack", "id": control["id"]}
        detail = client.get(f"/v1/recordings/{identity['meeting_id']}", headers=API).json()
        qualities = {s["stream_id"]: s for s in detail["audio"]}
        first = qualities[identity["stream_id"]]
        assert first["accepted_samples"] == 200 and first["last_durable_sample"] == 300
        assert first["end_received"] and first["pending_input"]
        assert first["known_gaps"] == []  # Possible loss is still eligible for replay, despite EOS.
        assert qualities[empty["stream_id"]]["accepted_samples"] == 0
        assert qualities[empty["stream_id"]]["known_gaps"] == []
        assert not qualities[empty["stream_id"]]["pending_input"]
        assert qualities[unknown["stream_id"]]["capture_end_unknown"]
        assert qualities[unknown["stream_id"]]["attribution_unknown"]
        finalized = {**gap, "id": gap["id"] + "/final", "final": True}
        socket.send_json(finalized)
        assert socket.receive_json() == {"type": "ack", "id": finalized["id"]}
    detail = client.get(f"/v1/recordings/{identity['meeting_id']}", headers=API).json()
    first = next(s for s in detail["audio"] if s["stream_id"] == identity["stream_id"])
    assert first["known_gaps"] == [{"start_sample": 100, "end_sample": 200}]
    assert first["pending_input"]  # Tail losses remain unknown before the drain deadline.
    assert (
        client.post(
            f"/v1/attempts/{attempt}/status",
            headers={"Authorization": "Bearer " + credential, "X-Worker-ID": "fixture-worker"},
            json={"participation": "ended", "reason": "fixture_done"},
        ).status_code
        == 200
    )
    with Session(database) as db:
        db.get(Attempt, uuid.UUID(attempt)).ended_at = datetime.now(UTC) - timedelta(seconds=30)
        db.commit()
    segmentation_pass(database)
    finalize_processing(database)
    detail = client.get(f"/v1/recordings/{identity['meeting_id']}", headers=API).json()
    response = client.get(f"/v1/recordings/{identity['meeting_id']}/exports/json", headers=API)
    assert response.status_code == 200
    exported = response.json()
    qualities = {s["stream_id"]: s for s in detail["audio"]}
    exported_qualities = {s["stream_id"]: s for s in exported["quality"]["streams"]}
    for metadata in (identity, empty, unknown):
        quality = qualities[metadata["stream_id"]]
        for key in (
            "accepted_samples",
            "last_durable_sample",
            "known_gaps",
            "pending_input",
            "capture_end_unknown",
            "attribution_unknown",
            "audio_deleted",
            "unprocessed_ranges",
        ):
            assert exported_qualities[metadata["stream_id"]][key] == quality[key]
        assert not quality["pending_input"]
    assert qualities[identity["stream_id"]]["known_gaps"] == [
        {"start_sample": 100, "end_sample": 200},
        {"start_sample": 300, "end_sample": 400},
    ]
    assert qualities[unknown["stream_id"]]["known_gaps"] == []
    assert qualities[unknown["stream_id"]]["capture_end_unknown"]
    assert exported["quality"]["attribution_unknown"]
    assert exported["quality"]["capture_end_unknown"]
    assert exported["quality"]["has_audio_gaps"]
    assert not exported["quality"]["no_audio_received"]


def test_long_voice_keeps_overlap_and_open_tail_across_incremental_restart(
    client, database, storage
):
    attempt, credential, identity = source(client)
    # Repeated real voiced PCM keeps VAD open across both 30-second core cuts.
    # This is a continuity fixture, not a natural-language recognition result.
    pcm = audio("german-a.wav")[16000:32000] * 160
    samples = len(pcm) // 2
    with client.websocket_connect(f"/v1/attempts/{attempt}/audio") as socket:
        authenticate(socket, credential)
        socket.send_json(begin(identity))
        assert socket.receive_json()["type"] == "ack"
        for sequence, start in enumerate(range(0, samples, 80000)):
            send_pcm(socket, identity, pcm[start * 2 : (start + 80000) * 2], sequence, start)
        segmentation_pass(database)
        with Session(database) as db:
            stream = db.scalar(select(AudioStream))
            assert stream.scan_sample == 480000 and not stream.scan_complete
            first_id = db.scalar(select(AsrJob.id))
        database.dispose()
        segmentation_pass(database)
        segmentation_pass(database)
        with Session(database) as db:
            stream = db.scalar(select(AudioStream))
            jobs = db.scalars(select(AsrJob).order_by(AsrJob.core_start)).all()
            assert [(j.core_start, j.core_end) for j in jobs] == [(0, 480000), (480000, 960000)]
            assert jobs[0].id == first_id
            assert stream.scan_sample == 960000 and not stream.scan_complete
        socket.send_json(
            {
                "type": "end",
                "id": begin(identity)["id"] + "/end",
                "stream_id": identity["stream_id"],
                "epoch": identity["epoch"],
                "final_sample": samples,
                "last_sequence": sequence,
            }
        )
        assert socket.receive_json()["type"] == "ack"
    segmentation_pass(database)
    with Session(database) as db:
        stream = db.scalar(select(AudioStream))
        jobs = db.scalars(select(AsrJob).order_by(AsrJob.core_start)).all()
        assert [(j.core_start, j.core_end) for j in jobs] == [
            (0, 480000),
            (480000, 960000),
            (960000, samples),
        ]
        assert [(j.start_sample, j.end_sample) for j in jobs] == [
            (0, 483200),
            (476800, 963200),
            (956800, samples),
        ]
        assert stream.scan_complete and stream.scan_sample == samples
        for job in jobs:
            runs = timeline(db, stream)[0]
            assert (
                read_pcm(runs[0].chunks, job.start_sample, job.end_sample)
                == (pcm[job.start_sample * 2 : job.end_sample * 2])
            )
        identifiers = {job.id for job in jobs}
    segmentation_pass(database)
    with Session(database) as db:
        assert {job.id for job in db.scalars(select(AsrJob))} == identifiers


def test_frozen_missing_range_beyond_scan_window_keeps_later_voice(client, database, storage):
    attempt, credential, identity = source(client)
    pcm = audio("german-a.wav") + b"\0\0" * 16000
    samples = len(pcm) // 2
    later = 16000 * 65
    with client.websocket_connect(f"/v1/attempts/{attempt}/audio") as socket:
        authenticate(socket, credential)
        socket.send_json(begin(identity))
        assert socket.receive_json()["type"] == "ack"
        send_pcm(socket, identity, pcm, 0, 0)
        send_pcm(socket, identity, pcm, 13, later)
        socket.send_json(
            {
                "type": "end",
                "id": begin(identity)["id"] + "/end",
                "stream_id": identity["stream_id"],
                "epoch": identity["epoch"],
                "final_sample": later + samples,
                "last_sequence": 13,
            }
        )
        assert socket.receive_json()["type"] == "ack"
    segmentation_pass(database)
    with Session(database) as db:
        stream = db.scalar(select(AudioStream))
        # EOS is not a reason to infer a loss before the retry/drain window closes.
        assert stream.scan_sample < later and not stream.scan_complete
        db.get(Attempt, uuid.UUID(attempt)).ended_at = datetime.now(UTC) - timedelta(seconds=30)
        db.commit()
    for _ in range(4):
        segmentation_pass(database)
    with Session(database) as db:
        stream = db.scalar(select(AudioStream))
        jobs = db.scalars(select(AsrJob).order_by(AsrJob.core_start)).all()
        assert len(jobs) == 2
        assert jobs[0].end_sample <= samples
        assert jobs[1].start_sample >= later
        assert stream.scan_complete and stream.scan_sample == later + samples
    data = client.get(f"/v1/recordings/{identity['meeting_id']}", headers=API).json()
    assert data["audio"][0]["known_gaps"] == [{"start_sample": samples, "end_sample": later}]


def test_reconnect_fences_old_socket_and_final_gap_resumes_active_speech(client, database, storage):
    attempt, credential, identity = source(client)
    pcm = audio("german-a.wav") + b"\0\0" * 16000
    samples = len(pcm) // 2
    first = {**identity, "sequence": 0, "start_sample": 0, "sample_count": samples}
    gap = {
        "type": "gap",
        "id": begin(identity)["id"] + "/gap",
        "stream_id": identity["stream_id"],
        "epoch": identity["epoch"],
        "sequence": 1,
        "start_sample": samples,
        "sample_count": 16000,
        "reason": "worker_buffer_limit",
        "final": True,
    }
    with client.websocket_connect(f"/v1/attempts/{attempt}/audio") as old:
        authenticate(old, credential)
        old.send_json(begin(identity))
        assert old.receive_json()["type"] == "ack"
        send_pcm(old, identity, pcm, 0, 0)
        with client.websocket_connect(f"/v1/attempts/{attempt}/audio") as current:
            authenticate(current, credential)
            # A stored chunk wins against an overflow after its ACK was lost.
            stored_gap = {
                **gap,
                "id": gap["id"] + "/stored",
                "sequence": 0,
                "start_sample": 0,
                "sample_count": samples,
            }
            for control in [stored_gap, gap, gap]:
                current.send_json(control)
                assert current.receive_json() == {"type": "ack", "id": control["id"]}
            # The superseded socket cannot backfill the now-final missing range.
            missing = {**identity, "sequence": 1, "start_sample": samples, "sample_count": 16000}
            old.send_bytes(frame(missing, b"\0\0" * 16000))
            assert old.receive_json() == {"type": "error", "reason": "ingest_rejected"}
            send_pcm(current, identity, pcm, 2, samples + 16000)
            # Identical durable PCM remains replayable even after its final-gap ACK.
            current.send_bytes(frame(first, pcm))
            assert current.receive_json()["type"] == "ack"
            for _ in range(3):
                segmentation_pass(database)
            with Session(database) as db:
                stream = db.scalar(select(AudioStream))
                assert stream.final_sample is None and not stream.scan_complete
                assert stream.scan_sample > samples + 16000
                jobs = db.scalars(select(AsrJob)).all()
                identifiers = {job.id for job in jobs}
                assert any(job.end_sample <= samples for job in jobs)
                assert any(job.start_sample >= samples + 16000 for job in jobs)
                assert all(
                    not (job.start_sample < samples + 16000 and job.end_sample > samples)
                    for job in jobs
                )
            current.send_bytes(frame(missing, b"\0\0" * 16000))
            assert current.receive_json() == {"type": "error", "reason": "ingest_rejected"}
    database.dispose()  # The final boundary and ASR identities survive a service restart.
    with client.websocket_connect(f"/v1/attempts/{attempt}/audio") as replay:
        authenticate(replay, credential)
        replay.send_json(gap)
        assert replay.receive_json() == {"type": "ack", "id": gap["id"]}
        send_pcm(replay, identity, pcm, 2, samples + 16000)
    segmentation_pass(database)
    data = client.get(f"/v1/recordings/{identity['meeting_id']}", headers=API).json()
    assert data["audio"][0]["known_gaps"] == [
        {"start_sample": samples, "end_sample": samples + 16000}
    ]
    assert data["asr"]["pending_source_seconds"] > 0
    assert data["asr"]["oldest_pending_seconds"] >= 0
    listed = client.get("/v1/recordings", headers=API).json()["items"][0]
    assert listed["provider"] == "webex"
    assert listed["quality"]["durable_sample_count"] == samples * 2
    assert listed["quality"]["finalized_gap_count"] == 1  # Stored-PCM gap does not count.
    with Session(database) as db:
        assert {job.id for job in db.scalars(select(AsrJob))} == identifiers
        assert len(db.scalars(select(AudioChunk)).all()) == 2


def test_speech_across_chunk_boundary_replays_after_restart_and_sources_remain_separate(
    client, database, storage
):
    attempt, credential, first = source(client)
    second = {
        **first,
        "stream_id": str(uuid.uuid4()),
        "epoch": str(uuid.uuid4()),
        "speaker_id": "speaker-B",
        "provider_source_id": "fixture:two",
        "monotonic_origin_ms": 1700,
    }
    pcm_a, pcm_b = audio("german-a.wav"), audio("german-b.wav")
    with client.websocket_connect(f"/v1/attempts/{attempt}/audio") as socket:
        authenticate(socket, credential)
        for identity in [first, second]:
            socket.send_json(begin(identity))
            socket.receive_json()
        send_pcm(socket, first, pcm_a[:32000], 0, 0)
        segmentation_pass(database)
        with Session(database) as db:
            assert not db.scalars(select(AsrJob)).all()
        # Release DB connections. Reconstruct the open voice from committed S3 data.
        database.dispose()
        for identity, pcm, offset in [(first, pcm_a, 16000), (second, pcm_b, 0)]:
            sequence = 1 if offset else 0
            while offset * 2 < len(pcm):
                piece = pcm[offset * 2 : (offset + 80000) * 2]
                send_pcm(socket, identity, piece, sequence, offset)
                offset += len(piece) // 2
                sequence += 1
            socket.send_json(
                {
                    "type": "end",
                    "id": begin(identity)["id"] + "/end",
                    "stream_id": identity["stream_id"],
                    "epoch": identity["epoch"],
                    "final_sample": offset,
                    "last_sequence": sequence - 1,
                }
            )
            socket.receive_json()
    for _ in range(10):
        segmentation_pass(database)
    with Session(database) as db:
        jobs = db.scalars(select(AsrJob)).all()
        identifiers = {job.id for job in jobs}
        assert len({job.stream_id for job in jobs}) == 2
        assert {job.binding["speaker_id"] for job in jobs} == {"speaker-A", "speaker-B"}
        first_stream = db.scalar(
            select(AudioStream).where(AudioStream.stream_id == uuid.UUID(first["stream_id"]))
        )
        assert any(
            job.stream_id == first_stream.id and job.start_sample < 16000 < job.end_sample
            for job in jobs
        )
        assert all(stream.scan_complete for stream in db.scalars(select(AudioStream)).all())
        for job in jobs:
            stream = db.get(AudioStream, job.stream_id)
            run = next(r for r in timeline(db, stream)[0] if r.start <= job.start_sample < r.end)
            original = pcm_a if job.binding["speaker_id"] == "speaker-A" else pcm_b
            assert (
                read_pcm(run.chunks, job.start_sample, job.end_sample)
                == original[job.start_sample * 2 : job.end_sample * 2]
            )
    segmentation_pass(database)
    with Session(database) as db:
        assert {job.id for job in db.scalars(select(AsrJob)).all()} == identifiers


def test_missing_end_finalizes_known_audio_without_inventing_tail_or_unlocking_worker(
    client, database, storage
):
    attempt, credential, identity = source(client)
    pcm = audio("german-a.wav")
    with client.websocket_connect(f"/v1/attempts/{attempt}/audio") as socket:
        authenticate(socket, credential)
        socket.send_json(begin(identity))
        socket.receive_json()
        send_pcm(socket, identity, pcm[:32000], 0, 0)
    # Confirmed end, drain expired; no EOS or evidence for lost tail duration.
    with Session(database) as db:
        stored = db.get(Attempt, uuid.UUID(attempt))
        stored.ended_at = datetime.now(UTC) - timedelta(seconds=30)
        db.commit()
    segmentation_pass(database)
    status = client.get(f"/v1/recordings/{identity['meeting_id']}", headers=API).json()
    assert status["audio"][0]["capture_end_unknown"] is True
    assert status["audio"][0]["known_gaps"] == []
    assert status["audio"][0]["segmentation_complete"] is True
    assert (
        client.post(f"/v1/recordings/{identity['meeting_id']}/attempts", headers=API).status_code
        == 409
    )


def test_sample_bound_source_change_closes_voice_and_preserves_old_speaker(
    client, database, storage
):
    attempt, credential, identity = source(client)
    changed = {**identity, "speaker_id": "speaker-B", "provider_source_id": "fixture:second"}
    pcm_b = audio("german-b.wav")
    with client.websocket_connect(f"/v1/attempts/{attempt}/audio") as socket:
        authenticate(socket, credential)
        socket.send_json(begin(identity))
        socket.receive_json()
        send_pcm(socket, identity, audio("german-a.wav")[:32000], 0, 0)
        socket.send_json(
            {
                "type": "bind",
                "id": begin(identity)["id"] + "/bind",
                "stream_id": identity["stream_id"],
                "epoch": identity["epoch"],
                "start_sample": 16000,
                "speaker_id": "speaker-B",
                "provider_source_id": "fixture:second",
                "source_kind": "speaker",
                "attribution_unknown": False,
            }
        )
        assert socket.receive_json()["type"] == "ack"
        send_pcm(socket, changed, pcm_b, 1, 16000)
        socket.send_json(
            {
                "type": "end",
                "id": begin(identity)["id"] + "/end",
                "stream_id": identity["stream_id"],
                "epoch": identity["epoch"],
                "final_sample": 16000 + len(pcm_b) // 2,
                "last_sequence": 1,
            }
        )
        assert socket.receive_json()["type"] == "ack"
    for _ in range(5):
        segmentation_pass(database)
    with Session(database) as db:
        jobs = db.scalars(select(AsrJob)).all()
        assert {job.binding["speaker_id"] for job in jobs} == {"speaker-A", "speaker-B"}
        for job in jobs:
            if job.binding["speaker_id"] == "speaker-A":
                assert job.end_sample <= 16000
                assert job.binding["provider_source_id"] == "fixture:one"
            else:
                assert job.start_sample >= 16000
                assert job.binding["provider_source_id"] == "fixture:second"


def test_job_capacity_keeps_unsegmented_audio_and_resumes_after_result_commit(
    client, database, storage, monkeypatch
):
    from meet.asr import commit_result

    attempt, credential, identity = source(client)
    second = {**identity, "stream_id": str(uuid.uuid4()), "epoch": str(uuid.uuid4())}
    pcm = audio("german-a.wav")
    with client.websocket_connect(f"/v1/attempts/{attempt}/audio") as socket:
        authenticate(socket, credential)
        for current in [identity, second]:
            socket.send_json(begin(current))
            socket.receive_json()
            send_pcm(socket, current, pcm, 0, 0)
            socket.send_json(
                {
                    "type": "end",
                    "id": begin(current)["id"] + "/end",
                    "stream_id": current["stream_id"],
                    "epoch": current["epoch"],
                    "final_sample": len(pcm) // 2,
                    "last_sequence": 0,
                }
            )
            socket.receive_json()
    monkeypatch.setenv("MEET_MAX_OPEN_ASR_JOBS", "1")
    get_settings.cache_clear()
    try:
        for _ in range(5):
            segmentation_pass(database)
        with Session(database) as db:
            jobs = db.scalars(select(AsrJob)).all()
            assert len(jobs) == 1
            blocked = db.scalar(select(AudioStream).where(AudioStream.scan_sample == 0))
            assert blocked is not None and not blocked.scan_complete
            blocked_id = blocked.id
            commit_result(db, jobs[0].id, {"text": "controlled completed result"})
        for _ in range(5):
            segmentation_pass(database)
        with Session(database) as db:
            job = db.scalar(select(AsrJob).where(AsrJob.status == "pending"))
            assert job.stream_id == blocked_id
            stream = db.get(AudioStream, blocked_id)
            run = timeline(db, stream)[0][0]
            assert read_pcm(run.chunks, job.start_sample, job.end_sample)
    finally:
        get_settings.cache_clear()


def test_coalesce_protocol_segments_merges_broken_sentences_without_lexical_blacklists():
    from meet.exports import _coalesce_protocol_segments

    # Standalone short answers in any language must never be dropped by lexical blacklists.
    short_dialogue = [
        {
            "id": "d1",
            "stream_id": "st1",
            "speaker_label": "Alice",
            "start": 1.0,
            "end": 2.4,
            "text": "Do we deploy today?",
            "words": [],
        },
        {
            "id": "d2",
            "stream_id": "st2",
            "speaker_label": "Bob",
            "start": 2.7,
            "end": 3.5,
            "text": "I don't know.",
            "words": [],
        },
        {
            "id": "d3",
            "stream_id": "st1",
            "speaker_label": "Alice",
            "start": 4.0,
            "end": 4.5,
            "text": "Okay.",
            "words": [],
        },
        {
            "id": "d4",
            "stream_id": "st2",
            "speaker_label": "Bob",
            "start": 5.0,
            "end": 5.4,
            "text": "Yes.",
            "words": [],
        },
    ]
    preserved = _coalesce_protocol_segments(short_dialogue)
    assert [s["text"] for s in preserved] == [
        "Do we deploy today?",
        "I don't know.",
        "Okay.",
        "Yes.",
    ]

    raw_segments = [
        {
            "id": "s1",
            "stream_id": "st1",
            "speaker_label": "Stefan Novak",
            "start": 10.0,
            "end": 18.0,
            "text": "Dann kann man noch.",
            "words": [],
        },
        {
            "id": "s2",
            "stream_id": "st2",
            "speaker_label": "Alex Weber",
            "start": 14.0,
            "end": 14.8,
            "text": "Genau richtig.",
            "words": [],
        },
        {
            "id": "s3",
            "stream_id": "st1",
            "speaker_label": "Stefan Novak",
            "start": 18.4,
            "end": 26.0,
            "text": "das gewollte Feature direkt im System aktivieren.",
            "words": [],
        },
        {
            "id": "s4",
            "stream_id": "st2",
            "speaker_label": "Alex Weber",
            "start": 27.0,
            "end": 34.0,
            "text": "Super, dann nehmen wir das so in das Protokoll auf.",
            "words": [],
        },
    ]
    coalesced = _coalesce_protocol_segments(raw_segments)
    assert len(coalesced) == 2
    assert coalesced[0]["speaker_label"] == "Stefan Novak"
    assert (
        coalesced[0]["text"]
        == "Dann kann man noch das gewollte Feature direkt im System aktivieren."
    )
    assert coalesced[1]["speaker_label"] == "Alex Weber"
    assert coalesced[1]["text"] == "Super, dann nehmen wir das so in das Protokoll auf."

    # Post-meeting edit on coalesced turn s1 (bound=26.0) still merges s3 without duplication,
    # while a new live segment s5 arriving at 28.0..31.0 (> 26.0) is never swallowed into s1.
    live_extended = [
        raw_segments[0],
        raw_segments[2],
        {
            "id": "s5",
            "stream_id": "st1",
            "speaker_label": "Stefan Novak",
            "start": 28.0,
            "end": 31.0,
            "text": "Und danach testen wir den Rollout.",
            "words": [],
        },
    ]
    bounded = _coalesce_protocol_segments(
        live_extended,
        protected_ids={"s1"},
        edit_bounds={"s1": 26.0},
    )
    assert [(b["id"], b["start"], b["end"]) for b in bounded] == [
        ("s1", 10.0, 26.0),
        ("s5", 28.0, 31.0),
    ]


def test_coalesce_protocol_segments_preserves_distinct_speaker_ids_sharing_display_name():
    from meet.exports import _coalesce_protocol_segments, group_transcript_turns

    same_name_segments = [
        {
            "id": "s1",
            "stream_id": "stream-a",
            "speaker_id": "spaces/room/devices/268",
            "participant_id": "spaces/room/devices/268",
            "speaker_label": "Alex Weber",
            "start": 5.0,
            "end": 11.0,
            "text": "Wir prüfen die getrennten Audioquellen.",
            "words": [],
        },
        {
            "id": "s2",
            "stream_id": "stream-b",
            "speaker_id": "spaces/room/devices/270",
            "participant_id": "spaces/room/devices/270",
            "speaker_label": "Alex Weber",
            "start": 13.0,
            "end": 19.0,
            "text": "Der zweite Teilnehmer spricht zur gleichen Zeit.",
            "words": [],
        },
    ]
    coalesced = _coalesce_protocol_segments(same_name_segments)
    assert len(coalesced) == 2
    assert coalesced[0]["speaker_id"] == "spaces/room/devices/268"
    assert coalesced[0]["stream_id"] == "stream-a"
    assert coalesced[1]["speaker_id"] == "spaces/room/devices/270"
    assert coalesced[1]["stream_id"] == "stream-b"

    turns = group_transcript_turns(coalesced)
    assert len(turns) == 2


def test_micro_noise_blips_are_discarded_and_sentence_pauses_stay_intact(client, database, storage):
    import struct

    import numpy as np

    from meet.processing import POST_ROLL

    attempt, credential, identity = source(client)
    raw = audio("german-a.wav")
    orig = struct.unpack(f"<{len(raw) // 2}h", raw)

    def scale(samples, factor):
        clipped = [max(-32768, min(32767, int(x * factor))) for x in samples]
        return struct.pack(f"<{len(clipped)}h", *clipped)

    # High-energy broadband rustle/white-noise burst (2.0 s, peak 2500 — triggered old GMM VAD 100%)
    # plus faint breath click, followed by two voiced clauses separated by a 630 ms natural pause.
    rng = np.random.default_rng(42)
    white_noise_2s = rng.integers(-2500, 2501, size=32000, dtype="<i2").tobytes()
    faint_breath = scale(orig[1600 : 1600 + 2880], 0.03)
    voiced_clause = raw[16000 * 2 : 24000 * 2]  # 0.5 s continuously voiced speech
    intra_pause_630ms = b"\0\0" * 10080  # 630 ms (< SILENCE = 720 ms)
    pcm = (
        b"\0\0" * 8000
        + white_noise_2s
        + b"\0\0" * 8000
        + faint_breath
        + b"\0\0" * 19200
        + voiced_clause
        + intra_pause_630ms
        + voiced_clause
        + b"\0\0" * 19200
        + faint_breath
        + b"\0\0" * 8000
    )
    total_samples = len(pcm) // 2
    speech_start_sample = 8000 + 32000 + 8000 + (len(faint_breath) // 2) + 19200
    speech_end_sample = speech_start_sample + (len(voiced_clause) // 2) * 2 + 10080

    with client.websocket_connect(f"/v1/attempts/{attempt}/audio") as socket:
        authenticate(socket, credential)
        socket.send_json(begin(identity))
        assert socket.receive_json()["type"] == "ack"
        last_seq = 0
        for last_seq, start in enumerate(range(0, total_samples, 80000)):
            send_pcm(
                socket,
                identity,
                pcm[start * 2 : (start + 80000) * 2],
                last_seq,
                start,
            )
        socket.send_json(
            {
                "type": "end",
                "id": begin(identity)["id"] + "/end",
                "stream_id": identity["stream_id"],
                "epoch": identity["epoch"],
                "final_sample": total_samples,
                "last_sequence": last_seq,
            }
        )
        assert socket.receive_json()["type"] == "ack"

    for _ in range(3):
        segmentation_pass(database)

    with Session(database) as db:
        stream = db.scalar(select(AudioStream))
        jobs = db.scalars(select(AsrJob).order_by(AsrJob.start_sample)).all()
        assert stream.scan_complete and stream.scan_sample == total_samples
        # Neither leading/trailing faint breath blips create phantom jobs,
        # nor does the 700 ms intra-sentence pause split the real utterance.
        assert len(jobs) == 1
        job = jobs[0]
        assert job.start_sample >= speech_start_sample - 4800
        assert job.end_sample >= speech_end_sample + POST_ROLL - 960


def test_coalesce_protocol_segments_keeps_intervening_qna_chronological_and_bounds_turns():
    from meet.exports import _coalesce_protocol_segments, group_transcript_turns

    qna_segments = [
        {
            "id": "q1",
            "stream_id": "st-alex",
            "speaker_id": "spk-alex",
            "speaker_label": "Alexander",
            "start": 10.0,
            "end": 18.0,
            "text": "Wie wollt ihr das denn bei Digitale Leute aufbauen?",
            "words": [],
        },
        {
            "id": "a1",
            "stream_id": "st-ben",
            "speaker_id": "spk-ben",
            "speaker_label": "Ben",
            "start": 18.4,
            "end": 20.3,
            "text": "Wir starten im Herbst.",
            "words": [],
        },
        {
            "id": "r1",
            "stream_id": "st-alex",
            "speaker_id": "spk-alex",
            "speaker_label": "Alexander",
            "start": 20.8,
            "end": 27.0,
            "text": "Ah super, das passt gut in unseren Zeitplan.",
            "words": [],
        },
        {
            "id": "r2",
            "stream_id": "st-alex",
            "speaker_id": "spk-alex",
            "speaker_label": "Alexander",
            "start": 35.0,
            "end": 42.0,
            "text": "Nach acht Sekunden Pause beginnt ein neuer Gedanke.",
            "words": [],
        },
    ]
    coalesced = _coalesce_protocol_segments(qna_segments)
    assert [c["id"] for c in coalesced] == ["q1", "a1", "r1", "r2"]
    assert [c["speaker_label"] for c in coalesced] == [
        "Alexander",
        "Ben",
        "Alexander",
        "Alexander",
    ]

    turns = group_transcript_turns(coalesced)
    assert [t["speaker"] for t in turns] == [
        "Alexander",
        "Ben",
        "Alexander",
        "Alexander",
    ]

    # Long monologue splits cleanly once merged turn span exceeds 45 s (both >1.2 s & <=1.2 s gaps).
    long_monologue = [
        {
            "id": f"m{i}",
            "stream_id": "st-alex",
            "speaker_id": "spk-alex",
            "speaker_label": "Alexander",
            "start": float(i * 20),
            "end": float(i * 20 + 18),
            "text": f"Abschnitt {i}.",
            "words": [],
        }
        for i in range(4)
    ]
    mono_coalesced = _coalesce_protocol_segments(long_monologue)
    assert len(mono_coalesced) == 2
    assert mono_coalesced[0]["end"] - mono_coalesced[0]["start"] <= 45.0
    assert mono_coalesced[1]["end"] - mono_coalesced[1]["start"] <= 45.0

    breath_split_monologue = [
        {
            "id": f"bm{i}",
            "stream_id": "st-alex",
            "speaker_id": "spk-alex",
            "speaker_label": "Alexander",
            "start": float(i * 15),
            "end": float(i * 15 + 14.5),
            "text": f"Atemabschnitt {i}.",
            "words": [],
        }
        for i in range(4)
    ]
    breath_coalesced = _coalesce_protocol_segments(breath_split_monologue)
    assert len(breath_coalesced) == 2
    assert breath_coalesced[0]["end"] - breath_coalesced[0]["start"] <= 45.0
    assert breath_coalesced[1]["end"] - breath_coalesced[1]["start"] <= 45.0

    # Sequential or slightly overlapping turn-taking replies in a pause are preserved,
    # while genuinely simultaneous short backchannels spoken mostly over speech are suppressed.
    reply_vs_backchannel = [
        {
            "id": "turn-1a",
            "stream_id": "st-alex",
            "speaker_id": "spk-alex",
            "speaker_label": "Alexander",
            "start": 0.0,
            "end": 5.0,
            "text": "Wir planen morgen schon früh",
            "words": [],
        },
        {
            "id": "bc-mid",
            "stream_id": "st-ben",
            "speaker_id": "spk-ben",
            "speaker_label": "Ben",
            "start": 2.2,
            "end": 2.9,
            "text": "Mhm.",
            "words": [],
        },
        {
            "id": "bc-straddle",
            "stream_id": "st-ben",
            "speaker_id": "spk-ben",
            "speaker_label": "Ben",
            "start": 4.65,
            "end": 5.15,
            "text": "Genau.",
            "words": [],
        },
        {
            "id": "turn-1b",
            "stream_id": "st-alex",
            "speaker_id": "spk-alex",
            "speaker_label": "Alexander",
            "start": 5.6,
            "end": 10.0,
            "text": "nach Köln zum Kunden zu fahren.",
            "words": [],
        },
        {
            "id": "pause-question",
            "stream_id": "st-ben",
            "speaker_id": "spk-ben",
            "speaker_label": "Ben",
            "start": 9.85,
            "end": 10.75,
            "text": "Mit dem Zug?",
            "words": [],
        },
        {
            "id": "turn-2",
            "stream_id": "st-alex",
            "speaker_id": "spk-alex",
            "speaker_label": "Alexander",
            "start": 11.1,
            "end": 14.0,
            "text": "Ja, direkt ab Hauptbahnhof.",
            "words": [],
        },
    ]
    filtered = _coalesce_protocol_segments(reply_vs_backchannel)
    assert [s["id"] for s in filtered] == ["turn-1a", "pause-question", "turn-2"]
    assert "nach Köln zum Kunden" in filtered[0]["text"]


def test_segment_stream_bounds_silence_scan_steps_and_avoids_duplicate_s3_reads(
    client, database, storage, monkeypatch
):
    from meet.processing import FRAME, SILENCE_CHECKPOINT, _is_short_noise_blip

    assert (
        _is_short_noise_blip(
            first=480000 + 2 * FRAME,
            last=480000 + 4 * FRAME,
            cursor=480000,
            voiced_frames=2,
            max_prob=0.55,
        )
        is False
    )

    attempt, credential, identity = source(client)
    total_samples = 16000 * 100  # 100 s pure silence (> 2 * 40 s SCAN_WINDOW pages)
    five_sec_silence = b"\0\0" * 80000

    with client.websocket_connect(f"/v1/attempts/{attempt}/audio") as socket:
        authenticate(socket, credential)
        socket.send_json(begin(identity))
        assert socket.receive_json()["type"] == "ack"
        last_seq = 0
        for last_seq, start in enumerate(range(0, total_samples, 80000)):
            send_pcm(socket, identity, five_sec_silence, last_seq, start)
        socket.send_json(
            {
                "type": "end",
                "id": begin(identity)["id"] + "/end",
                "stream_id": identity["stream_id"],
                "epoch": identity["epoch"],
                "final_sample": total_samples,
                "last_sequence": last_seq,
            }
        )
        assert socket.receive_json()["type"] == "ack"

    read_keys: list[str] = []
    orig_read = storage.read

    def counting_read(key: str) -> bytes:
        read_keys.append(key)
        return orig_read(key)

    monkeypatch.setattr(storage, "read", counting_read)

    segmentation_pass(database)
    assert len(read_keys) == len(set(read_keys)) == 9
    with Session(database) as db:
        stream = db.scalar(select(AudioStream))
        assert stream.scan_sample == 4 * SILENCE_CHECKPOINT
        assert stream.scan_complete is False

    segmentation_pass(database)
    with Session(database) as db:
        stream = db.scalar(select(AudioStream))
        assert stream.scan_sample == 8 * SILENCE_CHECKPOINT
        assert stream.scan_complete is False

    segmentation_pass(database)
    with Session(database) as db:
        stream = db.scalar(select(AudioStream))
        assert stream.scan_sample == total_samples
        assert stream.scan_complete is True


def test_speech_section_cuts_long_monologue_at_breath_pause_before_hard_limit():
    from meet.processing import RATE, SOFT_MAX_SEGMENT, speech_section

    half_sec_voiced = audio("german-a.wav")[16000:32000]  # 0.5 s voiced PCM
    # 16.0 s continuous speech (> SOFT_MAX_SEGMENT = 14 s), then 420 ms breath pause
    # (< SILENCE = 720 ms, >= SOFT_SILENCE = 360 ms), then 8.0 s more speech.
    pcm = half_sec_voiced * 32 + (b"\0\0" * 6720) + half_sec_voiced * 16
    section, cursor = speech_section(pcm, 0, terminal=True)
    assert section is not None
    start, end, core_end = section
    assert start == 0
    assert SOFT_MAX_SEGMENT <= core_end < 18 * RATE
    assert end == core_end
    next_section, next_cursor = speech_section(pcm[cursor * 2 :], cursor, terminal=True)
    assert next_section is not None
    assert next_section[0] >= cursor
    assert next_cursor == len(pcm) // 2


def test_timeline_coalesces_same_speaker_chunks_when_participant_name_resolves(
    client, database, storage
):
    from meet.processing import timeline

    attempt, credential, identity = source(client)
    bound_id = {
        **identity,
        "provider_source_id": "google_meet:rec:receiver:1",
        "source_kind": "speaker",
        "speaker_id": "spaces/room/devices/192",
        "participant_id": "spaces/room/devices/192",
        "attribution_unknown": False,
    }
    pcm_chunk = audio("german-a.wav")[: 16000 * 2 * 2]  # 2.0 s PCM
    with client.websocket_connect(f"/v1/attempts/{attempt}/audio") as socket:
        authenticate(socket, credential)
        socket.send_json(begin(bound_id))
        assert socket.receive_json()["type"] == "ack"
        # Chunk 0: speaker_id verified, participant_name not yet resolved.
        send_pcm(socket, bound_id, pcm_chunk, 0, 0)
        # Bind at sample 32000: same verified speaker_id, participant_name resolved!
        named_id = {**bound_id, "participant_name": "Alex Weber"}
        socket.send_json(
            {
                "type": "bind",
                "id": "bind-name",
                "stream_id": identity["stream_id"],
                "epoch": identity["epoch"],
                "start_sample": 32000,
                "provider_source_id": named_id["provider_source_id"],
                "source_kind": "speaker",
                "speaker_id": named_id["speaker_id"],
                "participant_id": named_id["participant_id"],
                "participant_name": "Alex Weber",
                "attribution_unknown": False,
            }
        )
        assert socket.receive_json()["type"] == "ack"
        send_pcm(socket, named_id, pcm_chunk, 1, 32000)
        socket.send_json(
            {
                "type": "end",
                "id": "e0",
                "stream_id": identity["stream_id"],
                "epoch": identity["epoch"],
                "final_sample": 64000,
                "last_sequence": 1,
            }
        )
        assert socket.receive_json()["type"] == "ack"

    with Session(database) as db:
        stream = db.scalar(select(AudioStream).where(AudioStream.attempt_id == uuid.UUID(attempt)))
        runs, terminal, _ = timeline(db, stream)
        assert terminal is True
        assert len(runs) == 1
        assert runs[0].start == 0 and runs[0].end == 64000
        assert runs[0].binding["speaker_id"] == "spaces/room/devices/192"
        assert runs[0].binding["participant_name"] == "Alex Weber"


def test_floor_holding_backchannels_and_multiplexed_sources_summary():
    from meet.exports import (
        _build_sources_summary,
        _coalesce_protocol_segments,
        _format_markdown_source_ids,
    )

    # Listener's isolated <=1.25s backchannel in a pause inside an >=8s non-question monologue
    # bridges the presenter's paragraph cleanly, while preserving real questions.
    monologue_with_pause_backchannel = [
        {
            "id": "m-part1",
            "stream_id": "st-vidya",
            "speaker_id": "spk-vidya",
            "speaker_label": "Maya Lindner-Berg",
            "start": 100.0,
            "end": 106.0,
            "text": "Hier im Word-Dokument haben wir die Datenschutzanforderungen",
            "words": [],
        },
        {
            "id": "m-bc",
            "stream_id": "st-nico",
            "speaker_id": "spk-nico",
            "speaker_label": "Nico Meier",
            "start": 106.4,
            "end": 107.1,
            "text": "Mhm.",
            "words": [],
        },
        {
            "id": "m-part2",
            "stream_id": "st-vidya",
            "speaker_id": "spk-vidya",
            "speaker_label": "Maya Lindner-Berg",
            "start": 107.5,
            "end": 114.0,
            "text": "für den PoC im Detail zusammengefasst.",
            "words": [],
        },
    ]
    merged = _coalesce_protocol_segments(monologue_with_pause_backchannel)
    assert len(merged) == 1
    assert merged[0]["speaker_label"] == "Maya Lindner-Berg"
    assert (
        merged[0]["text"] == "Hier im Word-Dokument haben wir die Datenschutzanforderungen "
        "für den PoC im Detail zusammengefasst."
    )

    # Multiplexed SFU receivers upgrade sample_text past 1-word interjections and list all slots.
    rec_id = "c126f396-4035-40de-bbe5-a3dae8e3889f"
    segs = [
        {
            "provider_source_id": f"google_meet:{rec_id}:receiver:3",
            "participant_id": "p-nico",
            "speaker_id": "p-nico",
            "participant_name": "Nico Meier",
            "speaker_label": "Nico Meier",
            "start": 10.0,
            "end": 10.6,
            "text": "ja",
        },
        {
            "provider_source_id": f"google_meet:{rec_id}:receiver:1",
            "participant_id": "p-nico",
            "speaker_id": "p-nico",
            "participant_name": "Nico Meier",
            "speaker_label": "Nico Meier",
            "start": 45.0,
            "end": 54.0,
            "text": "Aus Acme.ONE-Sicht ist uns wichtig, dass kein Kamerabild gespeichert wird.",
        },
    ]
    sources = _build_sources_summary(
        attempts=[],
        streams=[],
        qualities=[],
        segments=segs,
        participant_names={"p-nico": "Nico Meier"},
    )
    assert len(sources) == 1
    assert (
        sources[0]["sample_text"]
        == "Aus Acme.ONE-Sicht ist uns wichtig, dass kein Kamerabild gespeichert wird."
    )
    assert sources[0]["provider_source_ids"] == [
        f"google_meet:{rec_id}:receiver:3",
        f"google_meet:{rec_id}:receiver:1",
    ]
    assert _format_markdown_source_ids(sources[0], rec_id) == "receiver:3, receiver:1"


def test_shared_sfu_dom_flap_canonicalization_and_multi_speaker_sources_summary(
    client, database, storage
):
    from meet.exports import export_data
    from meet.models import AsrJob, Attempt, AudioStream, Recording, TranscriptSegment

    attempt_id, _, identity = source(client)
    att_uuid = uuid.UUID(attempt_id)
    t0_iso = "2026-11-19T09:00:00+00:00"

    with Session(database) as db:
        att = db.get(Attempt, att_uuid)
        rec = db.get(Recording, att.recording_id)
        rec.participation = "ended"
        rec.processing = "completed"
        att.ended_at = datetime.now(UTC)
        att.end_reason = "room_empty"
        att.diagnostics = {
            "participant_sources": {
                "available": True,
                "total": 5,
                "sources": [
                    {
                        "participant_id": "spaces/r/devices/526",
                        "participant_name": "Alex Weber",
                        "audio_csis": [101],
                        "share_audio_csis": [],
                    },
                    {
                        "participant_id": "spaces/r/devices/529",
                        "participant_name": "Markus Brandt",
                        "audio_csis": [102],
                        "share_audio_csis": [],
                    },
                    {
                        "participant_id": "spaces/r/devices/532",
                        "participant_name": "Clara Berger",
                        "audio_csis": [103],
                        "share_audio_csis": [],
                    },
                    {
                        "participant_id": "spaces/r/devices/525",
                        "participant_name": "Katrin Sommer",
                        "audio_csis": [104],
                        "share_audio_csis": [],
                    },
                    {
                        "participant_id": "spaces/r/devices/537",
                        "participant_name": "Maren Keller",
                        "audio_csis": [105],
                        "share_audio_csis": [],
                    },
                ],
            },
            "receiver_sources": [
                {
                    "provider_source_id": f"google_meet:{rec.id}:receiver:1",
                    "source_kind": "speaker",
                    "signaled_participant_id": "spaces/r/devices/529",
                    "participant_name": "Markus Brandt",
                },
                {
                    "provider_source_id": f"google_meet:{rec.id}:receiver:2",
                    "source_kind": "speaker",
                    "signaled_participant_id": "spaces/r/devices/537",
                    "participant_name": "Maren Keller",
                },
                {
                    "provider_source_id": f"google_meet:{rec.id}:receiver:3",
                    "source_kind": "speaker",
                    "signaled_participant_id": "spaces/r/devices/532",
                    "participant_name": "Clara Berger",
                },
            ],
        }
        streams: list[AudioStream] = []
        for idx in (1, 2, 3):
            st = AudioStream(
                attempt_id=att.id,
                stream_id=uuid.uuid4(),
                epoch=uuid.uuid4(),
                contract={
                    "provider_source_id": f"google_meet:{rec.id}:receiver:{idx}",
                    "source_kind": "speaker",
                    "speaker_id": None,
                    "attribution_unknown": True,
                    "session_utc_origin": t0_iso,
                    "monotonic_origin_ms": 0,
                    "session_monotonic_origin_ms": 0,
                },
                final_sample=16000 * 120,
                last_sequence=0,
                scan_complete=True,
            )
            db.add(st)
            streams.append(st)
        db.flush()

        # Simulate transient DOM viewport name flaps on shared SFU receivers:
        # - Maria (devices/537) has "Alex Weber" on her first 0.3s clause "Frage dazu."
        # - Kerstin (devices/525) has "Alex Weber" on an early short clause
        # - Martin (devices/529) has a mid-sentence 0.25s flap "Was war" inside his turn
        raw_segs = [
            (
                streams[0],
                "spaces/r/devices/526",
                "Alex Weber",
                10.0,
                22.0,
                "Wir starten mit dem Board-Review.",
            ),
            (
                streams[2],
                "spaces/r/devices/525",
                "Alex Weber",
                30.0,
                30.3,
                "Diesmal",
            ),
            (
                streams[2],
                "spaces/r/devices/525",
                "Katrin Sommer",
                30.4,
                36.0,
                "habe ich sechs Usability-Tickets vorbereitet.",
            ),
            (
                streams[0],
                "spaces/r/devices/529",
                "Markus Brandt",
                50.0,
                52.0,
                "Irgendwann",
            ),
            (
                streams[0],
                "spaces/r/devices/529",
                "Alex Weber",
                52.1,
                52.35,
                "was war",
            ),
            (
                streams[0],
                "spaces/r/devices/529",
                "Markus Brandt",
                52.4,
                57.0,
                "da war das neue Logo schon im PR enthalten.",
            ),
            (
                streams[2],
                "spaces/r/devices/532",
                "Clara Berger",
                70.0,
                78.0,
                "Für den E-Mail-Kanal brauche ich noch ein Testpostfach.",
            ),
            (
                streams[1],
                "spaces/r/devices/537",
                "Alex Weber",
                90.0,
                90.3,
                "Frage dazu.",
            ),
            (
                streams[1],
                "spaces/r/devices/537",
                "Maren Keller",
                90.4,
                99.0,
                "Können wir die Changelogs automatisiert in Slack teilen?",
            ),
        ]
        for idx, (st, pid, flapped_name, s_sec, e_sec, text) in enumerate(raw_segs):
            jid = f"{idx + 1:064x}"
            src_id = st.contract["provider_source_id"]
            binding = {
                "provider_source_id": src_id,
                "source_kind": "speaker",
                "speaker_id": pid,
                "participant_id": pid,
                "participant_name": flapped_name,
                "attribution_unknown": False,
            }
            db.add(
                AsrJob(
                    id=jid,
                    stream_id=st.id,
                    start_sample=int(s_sec * 16000),
                    end_sample=int(e_sec * 16000),
                    core_start=int(s_sec * 16000),
                    core_end=int(e_sec * 16000),
                    binding=binding,
                    status="completed",
                )
            )
            db.flush()
            db.add(
                TranscriptSegment(
                    id=jid,
                    result={
                        "id": jid,
                        "stream_id": str(st.stream_id),
                        "epoch": str(st.epoch),
                        **binding,
                        "session_utc_origin": t0_iso,
                        "start": s_sec,
                        "end": e_sec,
                        "text": text,
                        "words": [{"word": w, "confidence": 0.9} for w in text.split()],
                        "confidence": 0.9,
                        "language": "German",
                    },
                )
            )
        db.commit()

        exported = export_data(db, rec)

    # 1. All 5 speakers appear in sources_summary with zero duplicates and zero missing speakers
    summary_names = [s["participant_name"] for s in exported["sources_summary"]]
    assert sorted(summary_names) == [
        "Alex Weber",
        "Clara Berger",
        "Katrin Sommer",
        "Maren Keller",
        "Markus Brandt",
    ]
    assert len(exported["sources_summary"]) == 5

    # 2. Flapped fragments are canonicalized by participant_id and coalesced cleanly
    seg_by_speaker = {s["speaker_label"]: s["text"] for s in exported["segments"]}
    assert "Irgendwann was war da war das neue Logo" in seg_by_speaker["Markus Brandt"]
    assert "Frage dazu. Können wir die Changelogs" in seg_by_speaker["Maren Keller"]
    assert "Diesmal habe ich sechs Usability-Tickets" in seg_by_speaker["Katrin Sommer"]


def test_parallel_stream_duration_dedup_screenshare_speaker_and_live_active_speaker(
    client, database, storage
):
    """Regression test for GitHub issues #16, #17, and #18."""
    import uuid as uuid_mod
    from datetime import UTC, datetime, timedelta

    from sqlalchemy.orm import Session

    from meet.exports import export_data
    from meet.models import (
        AsrJob,
        Attempt,
        AudioChunk,
        AudioStream,
        Recording,
        TranscriptSegment,
    )

    now = datetime(2026, 11, 19, 10, 0, 0, tzinfo=UTC)
    rec_id = uuid_mod.uuid4()
    att_id = uuid_mod.uuid4()
    origin_iso = now.isoformat()
    one_min_samples = 60 * 16000  # 60s per track -> 3 parallel tracks = 180s summed, 60s wall-clock

    with Session(database) as db:
        rec = Recording(
            id=rec_id,
            idempotency_key=f"issues-16-17-18-{rec_id}",
            request_digest=rec_id.hex,
            meeting_url="https://meet.google.com/abc-defg-hij",
            provider="google_meet",
            title="Live 3-Track Regression",
            starts_at=now,
            ends_at=now + timedelta(hours=1),
            participation="capturing",
            processing="pending",
            protocol_meta={},
        )
        att = Attempt(
            id=att_id,
            recording_id=rec_id,
            credential_hash=rec_id.hex,
            credential_expires_at=now + timedelta(hours=2),
            worker_id="worker-issues",
            diagnostics={
                "streams": 3,
                "active_audio_samples": 30 * 16000,
                "participant_sources": {"paused": False, "total": 3, "sources": []},
                "receiver_sources": [
                    {
                        "provider_source_id": f"google_meet:{rec_id}:receiver:0",
                        "signaled_participant_id": "devices/person-a-mic",
                        "participant_name": "Person A",
                        "source_kind": "speaker",
                        "rtp_stats": {"audio_level": 0.0},
                    },
                    {
                        "provider_source_id": f"google_meet:{rec_id}:receiver:1",
                        "signaled_participant_id": "devices/person-e",
                        "participant_name": "Person E",
                        "source_kind": "speaker",
                        "rtp_stats": {"audio_level": 0.08},
                    },
                    {
                        "provider_source_id": f"google_meet:{rec_id}:receiver:2",
                        "signaled_participant_id": "devices/person-a-share",
                        "participant_name": "Person A",
                        "source_kind": "screen_share",
                        "rtp_stats": {"audio_level": 0.0},
                    },
                ],
            },
        )
        db.add(rec)
        db.flush()
        db.add(att)
        db.flush()

        streams_by_idx = []
        for idx, (pid, pname, skind) in enumerate(
            [
                ("devices/person-a-mic", "Person A", "speaker"),
                ("devices/person-e", "Person E", "speaker"),
                ("devices/person-a-share", "Person A", "screen_share"),
            ]
        ):
            st_id = uuid_mod.uuid4()
            st_ext = uuid_mod.uuid4()
            ep = uuid_mod.uuid4()
            st = AudioStream(
                id=st_id,
                attempt_id=att_id,
                stream_id=st_ext,
                epoch=ep,
                contract={
                    "session_utc_origin": origin_iso,
                    "monotonic_origin_ms": 0,
                    "session_monotonic_origin_ms": 0,
                    "provider_source_id": f"google_meet:{rec_id}:receiver:{idx}",
                    "participant_id": pid,
                    "participant_name": pname,
                    "source_kind": skind,
                    "attribution_unknown": False,
                },
                scan_complete=False,
            )
            db.add(st)
            db.flush()
            db.add(
                AudioChunk(
                    id=f"iss-chunk-{rec_id.hex[:8]}-{idx}",
                    stream_id=st_id,
                    sequence=0,
                    start_sample=0,
                    sample_count=one_min_samples,
                    object_key=f"recordings/{rec_id}/{st_ext}/0.pcm",
                    object_size=one_min_samples * 2,
                    checksum="a" * 64,
                    contract={
                        "provider_source_id": f"google_meet:{rec_id}:receiver:{idx}",
                        "participant_id": pid,
                        "participant_name": pname,
                        "source_kind": skind,
                        "attribution_unknown": False,
                    },
                )
            )
            streams_by_idx.append((st_id, st_ext, ep))

        # Person A has segments on BOTH mic device and screen-share device (#16)
        for job_idx, (st_idx, pid, skind, s0, s1, txt) in enumerate(
            [
                (0, "devices/person-a-mic", "speaker", 2.0, 22.0, "Hauptbeitrag von Person A."),
                (
                    2,
                    "devices/person-a-share",
                    "screen_share",
                    30.0,
                    38.0,
                    "Kurzer Nachtrag während Screenshare.",
                ),
            ]
        ):
            st_id, st_ext, ep = streams_by_idx[st_idx]
            jid = f"iss-job-{rec_id.hex[:8]}-{job_idx}"
            db.add(
                AsrJob(
                    id=jid,
                    stream_id=st_id,
                    start_sample=int(s0 * 16000),
                    end_sample=int(s1 * 16000),
                    core_start=int(s0 * 16000),
                    core_end=int(s1 * 16000),
                    binding={"participant_id": pid, "participant_name": "Person A"},
                    status="completed",
                )
            )
            db.flush()
            db.add(
                TranscriptSegment(
                    id=jid,
                    result={
                        "id": jid,
                        "stream_id": str(st_ext),
                        "epoch": str(ep),
                        "session_utc_origin": origin_iso,
                        "provider_source_id": f"google_meet:{rec_id}:receiver:{st_idx}",
                        "participant_id": pid,
                        "speaker_id": pid,
                        "participant_name": "Person A",
                        "source_kind": skind,
                        "attribution_unknown": False,
                        "start": s0,
                        "end": s1,
                        "text": txt,
                        "words": [],
                        "confidence": 0.95,
                    },
                )
            )

        # Person F has a pending ASR job (not yet transcribed) during the live call (#17)
        st0_id = streams_by_idx[0][0]
        db.add(
            AsrJob(
                id=f"iss-pending-{rec_id.hex[:8]}",
                stream_id=st0_id,
                start_sample=40 * 16000,
                end_sample=45 * 16000,
                core_start=40 * 16000,
                core_end=45 * 16000,
                binding={"participant_id": "devices/person-f", "participant_name": "Person F"},
                status="pending",
            )
        )
        db.commit()

    headers = {"Authorization": "Bearer fixture-api-token"}

    # #18: Wall-clock duration_seconds is 60.0s (not 180.0s); durable_sample_count stays exact
    list_resp = client.get("/v1/recordings", headers=headers)
    assert list_resp.status_code == 200
    listed = next(item for item in list_resp.json()["items"] if item["id"] == str(rec_id))
    assert listed["quality"]["durable_sample_count"] == 3 * one_min_samples
    assert listed["quality"]["duration_seconds"] == 60.0

    detail_resp = client.get(f"/v1/recordings/{rec_id}", headers=headers)
    assert detail_resp.status_code == 200
    detail = detail_resp.json()
    assert detail["ingest"]["durable_sample_count"] == 3 * one_min_samples
    assert detail["ingest"]["duration_seconds"] == 60.0
    assert detail["live_status"]["audio_seconds"] == 60.0
    assert detail["live_status"]["active_speakers"] == ["Person E"]

    # #16 + #17: Person A merged across mic + screenshare; live Person E + pending F visible
    with Session(database) as db:
        rec = db.get(Recording, rec_id)
        exported_live = export_data(db, rec)

    by_name = {s["participant_name"]: s for s in exported_live["sources_summary"]}
    assert sorted(by_name.keys()) == ["Person A", "Person E", "Person F"]
    person_a = by_name["Person A"]
    assert person_a["segment_count"] == 2
    assert person_a["speech_seconds"] == 28.0
    assert sorted(person_a["signaled_participant_ids"]) == [
        "devices/person-a-mic",
        "devices/person-a-share",
    ]
    assert person_a["source_kind"] == "speaker"
    assert by_name["Person E"]["segment_count"] == 0
    assert by_name["Person F"]["segment_count"] == 0

    # Once completed, 0-segment live/pending placeholders do not pollute the finished protocol
    with Session(database) as db:
        rec = db.get(Recording, rec_id)
        rec.participation = "ended"
        rec.processing = "completed"
        db.commit()
        exported_done = export_data(db, rec)

    assert [s["participant_name"] for s in exported_done["sources_summary"]] == ["Person A"]


def test_finalize_processing_transient_llm_summary_retry_and_permanent_bypass(
    client, database, monkeypatch
):
    from test_recordings import create

    from meet import summary as summary_mod
    from meet.llm import LlmCallError
    from meet.models import Recording

    monkeypatch.setenv("MEET_ENABLE_LLM_SUMMARY", "true")
    monkeypatch.setenv("MEET_OLLAMA_URL", "http://127.0.0.1:11434")
    get_settings.cache_clear()

    # 1. Transient error retries twice (15s, 45s via summary_claim_until) and succeeds on attempt 2
    rec1 = uuid.UUID(create(client, key="llm-retry-transient-ok"))
    with Session(database) as db:
        r = db.get(Recording, rec1)
        r.participation = "ended"
        r.processing = "pending"
        db.commit()

    calls1 = {"n": 0}

    def fake_gen_recover(db, rec_id):
        calls1["n"] += 1
        if calls1["n"] == 1:
            raise LlmCallError("llm_http_502", transient=True, status_code=502)
        rec = db.get(Recording, rec_id)
        meta = dict(rec.protocol_meta or {})
        meta["summary"] = {"summary": "Erfolgreiche Zusammenfassung nach Retry."}
        rec.protocol_meta = meta
        db.commit()
        return meta["summary"]

    monkeypatch.setattr(summary_mod, "generate_protocol_summary", fake_gen_recover)
    finalize_processing(database)
    with Session(database) as db:
        r = db.get(Recording, rec1)
        assert r.processing == "processing"
        assert r.protocol_meta["summary_retry_count"] == 1
        assert r.protocol_meta.get("summary_claim_until")
        # Backoff blocks immediate re-claim
    finalize_processing(database)
    assert calls1["n"] == 1
    with Session(database) as db:
        r = db.get(Recording, rec1)
        meta = dict(r.protocol_meta)
        meta["summary_claim_until"] = (datetime.now(UTC) - timedelta(seconds=1)).isoformat()
        r.protocol_meta = meta
        db.commit()
    finalize_processing(database)
    assert calls1["n"] == 2
    with Session(database) as db:
        r = db.get(Recording, rec1)
        assert r.processing == "completed"
        assert "summary_retry_count" not in (r.protocol_meta or {})
        assert "summary_claim_until" not in (r.protocol_meta or {})
        assert r.protocol_meta["summary"]["summary"] == "Erfolgreiche Zusammenfassung nach Retry."

    # 2. Permanent 401 completes immediately without retry
    rec2 = uuid.UUID(create(client, key="llm-retry-permanent-401"))
    with Session(database) as db:
        r = db.get(Recording, rec2)
        r.participation = "ended"
        r.processing = "pending"
        db.commit()

    def fake_gen_401(db, rec_id):
        raise LlmCallError("llm_http_401", transient=False, status_code=401)

    monkeypatch.setattr(summary_mod, "generate_protocol_summary", fake_gen_401)
    finalize_processing(database)
    with Session(database) as db:
        r = db.get(Recording, rec2)
        assert r.processing == "completed"
        assert "summary_retry_count" not in (r.protocol_meta or {})

    # 3. Exhausting 3 total attempts (initial + 2 retries) completes without stalling
    rec3 = uuid.UUID(create(client, key="llm-retry-exhaust"))
    with Session(database) as db:
        r = db.get(Recording, rec3)
        r.participation = "ended"
        r.processing = "pending"
        db.commit()

    calls3 = {"n": 0}

    def fake_gen_timeout(db, rec_id):
        calls3["n"] += 1
        raise LlmCallError("llm_timeout", transient=True)

    monkeypatch.setattr(summary_mod, "generate_protocol_summary", fake_gen_timeout)
    for expected_retry in (1, 2):
        finalize_processing(database)
        with Session(database) as db:
            r = db.get(Recording, rec3)
            assert r.processing == "processing"
            assert r.protocol_meta["summary_retry_count"] == expected_retry
            meta = dict(r.protocol_meta)
            meta["summary_claim_until"] = (datetime.now(UTC) - timedelta(seconds=1)).isoformat()
            r.protocol_meta = meta
            db.commit()
    finalize_processing(database)
    assert calls3["n"] == 3
    with Session(database) as db:
        r = db.get(Recording, rec3)
        assert r.processing == "completed"
        assert "summary_retry_count" not in (r.protocol_meta or {})

    # 4. Failed ASR job is never masked by LLM retry and clears summary_retry_count
    rec4 = uuid.UUID(create(client, key="llm-retry-asr-failed"))
    with Session(database) as db:
        r = db.get(Recording, rec4)
        r.participation = "ended"
        r.processing = "pending"
        r.protocol_meta = {"summary_retry_count": 1}
        att = Attempt(
            recording_id=rec4,
            credential_hash="0" * 64,
            credential_expires_at=datetime.now(UTC) + timedelta(hours=1),
            ended_at=datetime.now(UTC),
            end_reason="normal",
        )
        db.add(att)
        db.flush()
        stream = AudioStream(
            attempt_id=att.id,
            stream_id=uuid.uuid4(),
            epoch=uuid.uuid4(),
            contract={"session_utc_origin": datetime.now(UTC).isoformat()},
            scan_complete=True,
        )
        db.add(stream)
        db.flush()
        db.add(
            AsrJob(
                id=f"failed-asr-{rec4.hex[:8]}",
                stream_id=stream.id,
                start_sample=0,
                end_sample=16000,
                core_start=0,
                core_end=16000,
                binding={},
                status="failed",
                error="asr_failed",
            )
        )
        db.commit()
    finalize_processing(database)
    with Session(database) as db:
        r = db.get(Recording, rec4)
        assert r.processing == "failed"
        assert "summary_retry_count" not in (r.protocol_meta or {})
    get_settings.cache_clear()
