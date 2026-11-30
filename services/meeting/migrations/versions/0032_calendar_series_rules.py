"""Add recurring calendar series rules and connection skip defaults."""

import sqlalchemy as sa
from alembic import op

revision = "0032"
down_revision = "0031"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column(
        "calendar_connections",
        sa.Column(
            "skip_private_events",
            sa.Boolean(),
            nullable=False,
            server_default=sa.false(),
        ),
    )
    op.add_column(
        "calendar_connections",
        sa.Column(
            "skip_one_on_one",
            sa.Boolean(),
            nullable=False,
            server_default=sa.false(),
        ),
    )

    op.add_column(
        "calendar_synced_events",
        sa.Column("series_id", sa.String(length=512), nullable=True),
    )
    op.add_column(
        "calendar_synced_events",
        sa.Column(
            "is_private",
            sa.Boolean(),
            nullable=False,
            server_default=sa.false(),
        ),
    )
    op.add_column(
        "calendar_synced_events",
        sa.Column("attendee_count", sa.Integer(), nullable=True),
    )
    op.add_column(
        "calendar_synced_events",
        sa.Column("template_id", sa.String(length=120), nullable=True),
    )
    op.create_index(
        "ix_calendar_synced_events_conn_series",
        "calendar_synced_events",
        ["connection_id", "series_id"],
    )

    op.create_table(
        "calendar_series_rules",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("connection_id", sa.Uuid(), nullable=False),
        sa.Column("series_id", sa.String(length=512), nullable=False),
        sa.Column("auto_record", sa.Boolean(), nullable=True),
        sa.Column("template_id", sa.String(length=120), nullable=True),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.func.now(),
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.ForeignKeyConstraint(
            ["connection_id"],
            ["calendar_connections.id"],
            ondelete="CASCADE",
        ),
        sa.UniqueConstraint(
            "connection_id",
            "series_id",
            name="uq_calendar_series_rules_conn_series",
        ),
    )
    op.create_index(
        "ix_calendar_series_rules_connection_id",
        "calendar_series_rules",
        ["connection_id"],
    )


def downgrade():
    op.drop_index("ix_calendar_series_rules_connection_id", table_name="calendar_series_rules")
    op.drop_table("calendar_series_rules")

    op.drop_index("ix_calendar_synced_events_conn_series", table_name="calendar_synced_events")
    op.drop_column("calendar_synced_events", "template_id")
    op.drop_column("calendar_synced_events", "attendee_count")
    op.drop_column("calendar_synced_events", "is_private")
    op.drop_column("calendar_synced_events", "series_id")

    op.drop_column("calendar_connections", "skip_one_on_one")
    op.drop_column("calendar_connections", "skip_private_events")
