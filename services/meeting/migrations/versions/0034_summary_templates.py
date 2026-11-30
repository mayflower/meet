"""Add shared team summary_templates table for structured meeting protocols."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0034"
down_revision = "0033"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "summary_templates",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("slug", sa.String(length=80), nullable=False),
        sa.Column("name", sa.String(length=80), nullable=False),
        sa.Column("when_to_use", sa.String(length=300), nullable=False, server_default=""),
        sa.Column("auto_select", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("summary_guidance", sa.String(length=300), nullable=False, server_default=""),
        sa.Column(
            "sections",
            postgresql.JSONB(astext_type=sa.Text()),
            nullable=False,
            server_default=sa.text("'[]'::jsonb"),
        ),
        sa.Column("is_builtin", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("created_by_email", sa.String(length=320), nullable=False, server_default=""),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.func.now(),
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.func.now(),
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("slug", name="uq_summary_templates_slug"),
    )
    op.create_index(
        "ix_summary_templates_created_by_email",
        "summary_templates",
        ["created_by_email"],
    )


def downgrade():
    op.drop_index("ix_summary_templates_created_by_email", table_name="summary_templates")
    op.drop_table("summary_templates")
