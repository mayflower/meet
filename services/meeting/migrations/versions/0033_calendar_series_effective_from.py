"""Add series rule effective_from boundary and synced event default_auto_record."""

import sqlalchemy as sa
from alembic import op

revision = "0033"
down_revision = "0032"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column(
        "calendar_series_rules",
        sa.Column("effective_from", sa.DateTime(timezone=True), nullable=True),
    )
    op.add_column(
        "calendar_synced_events",
        sa.Column(
            "default_auto_record",
            sa.Boolean(),
            nullable=False,
            server_default=sa.false(),
        ),
    )
    op.execute(
        sa.text(
            """
            UPDATE calendar_synced_events AS e
            SET default_auto_record = TRUE
            FROM calendar_connections AS c
            WHERE e.connection_id = c.id
              AND e.is_self_organized = TRUE
              AND (
                e.auto_record = TRUE
                OR (c.skip_private_events = TRUE AND e.is_private = TRUE)
                OR (
                  c.skip_one_on_one = TRUE
                  AND e.attendee_count IS NOT NULL
                  AND e.attendee_count <= 2
                )
              )
            """
        )
    )


def downgrade():
    op.drop_column("calendar_synced_events", "default_auto_record")
    op.drop_column("calendar_series_rules", "effective_from")
