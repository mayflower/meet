"""Add per-recipient delivery_recipients table and pre-migration zero-replay cutover."""

import sqlalchemy as sa
from alembic import op

revision = "0035"
down_revision = "0034"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "delivery_recipients",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("recording_id", sa.Uuid(), nullable=False),
        sa.Column("recipient_email", sa.String(length=320), nullable=False),
        sa.Column("recipient_class", sa.String(length=16), nullable=False),
        sa.Column("source", sa.String(length=32), nullable=False),
        sa.Column("message_id", sa.String(length=300), nullable=False),
        sa.Column(
            "status",
            sa.String(length=32),
            nullable=False,
            server_default="pending",
        ),
        sa.Column("attempts", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("retry_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("smtp_code", sa.Integer(), nullable=True),
        sa.Column("error", sa.String(length=64), nullable=True),
        sa.Column("sending_started_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("delivered_at", sa.DateTime(timezone=True), nullable=True),
        sa.ForeignKeyConstraint(
            ["recording_id"],
            ["deliveries.recording_id"],
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("message_id", name="uq_delivery_recipients_message_id"),
        sa.UniqueConstraint(
            "recording_id",
            "recipient_email",
            name="uq_delivery_recipients_recording_email",
        ),
        sa.CheckConstraint(
            "recipient_class IN ('internal', 'external')",
            name="ck_delivery_recipients_class",
        ),
        sa.CheckConstraint(
            "source IN ('inviter', 'result_recipient')",
            name="ck_delivery_recipients_source",
        ),
        sa.CheckConstraint(
            "status IN ('pending', 'sending', 'delivered', 'failed', 'delivery_unknown')",
            name="ck_delivery_recipients_status",
        ),
    )
    op.create_index(
        "ix_delivery_recipients_recording_id",
        "delivery_recipients",
        ["recording_id"],
    )
    op.create_index(
        "ix_delivery_recipients_active",
        "delivery_recipients",
        ["status", "retry_at"],
        postgresql_where=sa.text("status IN ('pending', 'sending')"),
    )

    # Clear legacy in-flight or pending deliveries so they never wedge retention or stay pending.
    op.execute(
        sa.text(
            "UPDATE deliveries "
            "SET status = 'delivery_unknown', error = 'process_interrupted' "
            "WHERE status = 'sending'"
        )
    )
    op.execute(
        sa.text(
            "UPDATE deliveries "
            "SET status = 'suppressed', error = 'pre_migration_cutoff', retry_at = NULL "
            "WHERE status = 'pending'"
        )
    )
    # Backfill pre_migration_cutoff tombstones for all already-completed or failed recordings.
    op.execute(
        sa.text(
            "INSERT INTO deliveries ("
            "  recording_id, message_id, status, recipients, accepted_recipients, "
            "  refused_codes, attempts, error"
            ") "
            "SELECT "
            "  r.id, "
            "  '<wortlaut.cutoff.' || replace(r.id::text, '-', '') || '@local>', "
            "  'suppressed', "
            "  '[]'::jsonb, "
            "  '[]'::jsonb, "
            "  '{}'::jsonb, "
            "  0, "
            "  'pre_migration_cutoff' "
            "FROM recordings r "
            "WHERE r.processing IN ('completed', 'failed') "
            "ON CONFLICT (recording_id) DO NOTHING"
        )
    )


def downgrade():
    op.drop_index("ix_delivery_recipients_active", table_name="delivery_recipients")
    op.drop_index("ix_delivery_recipients_recording_id", table_name="delivery_recipients")
    op.drop_table("delivery_recipients")
    op.execute(sa.text("UPDATE deliveries SET status = 'failed' WHERE status = 'partial'"))
    # Preserve pre_migration_cutoff tombstones so rolling back cannot replay historical emails.
