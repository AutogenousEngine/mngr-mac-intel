"""Unit tests for the question a create raises about a master password (``specs/master-password/spec.md``, 5.11)."""

from pathlib import Path

import pytest

from imbue.minds.config.data_types import InstallationPaths
from imbue.minds.desktop_client.conftest import make_fake_imbue_cloud_cli
from imbue.minds.desktop_client.conftest import make_session_store_for_test
from imbue.minds.desktop_client.conftest import protect_account_for_test
from imbue.minds.desktop_client.minds_config import MindsConfig
from imbue.minds.desktop_client.session_store import MultiAccountSessionStore
from imbue.minds.desktop_client.workspace_create import MASTER_PASSWORD_REQUIRED_FOR_CREATE_MESSAGE
from imbue.minds.desktop_client.workspace_create import account_key_state_for_create
from imbue.minds.desktop_client.workspace_create import is_create_awaiting_master_password_answer
from imbue.minds.desktop_client.workspace_create import is_master_password_question_raised_by_create
from imbue.minds.desktop_client.workspace_record_changes import AccountKeyState
from imbue.minds.primitives import BackupProvider
from imbue.minds.primitives import LaunchMode

_USER_ID = "user-61204"
_EMAIL = "user-61204@example.com"


def test_a_local_create_with_backups_under_an_account_with_no_master_password_raises_the_question() -> None:
    assert is_master_password_question_raised_by_create(
        AccountKeyState.DEFAULT, LaunchMode.DOCKER, BackupProvider.IMBUE_CLOUD
    )


@pytest.mark.parametrize("launch_mode", [mode for mode in LaunchMode if mode is not LaunchMode.IMBUE_CLOUD])
@pytest.mark.parametrize("backup_provider", [BackupProvider.IMBUE_CLOUD, BackupProvider.API_KEY])
def test_every_compute_but_imbue_cloud_and_every_backup_destination_raises_the_question(
    launch_mode: LaunchMode, backup_provider: BackupProvider
) -> None:
    assert is_master_password_question_raised_by_create(AccountKeyState.DEFAULT, launch_mode, backup_provider)


def test_a_create_under_no_account_raises_no_question() -> None:
    assert not is_master_password_question_raised_by_create(None, LaunchMode.DOCKER, BackupProvider.API_KEY)


def test_a_create_under_an_account_with_a_master_password_raises_no_question() -> None:
    assert not is_master_password_question_raised_by_create(
        AccountKeyState.PROTECTED, LaunchMode.DOCKER, BackupProvider.IMBUE_CLOUD
    )


def test_a_create_on_imbue_cloud_raises_no_question() -> None:
    assert not is_master_password_question_raised_by_create(
        AccountKeyState.DEFAULT, LaunchMode.IMBUE_CLOUD, BackupProvider.IMBUE_CLOUD
    )


def test_a_create_with_backups_off_raises_no_question() -> None:
    assert not is_master_password_question_raised_by_create(
        AccountKeyState.DEFAULT, LaunchMode.DOCKER, BackupProvider.CONFIGURE_LATER
    )


def _signed_in_session_store(tmp_path: Path) -> MultiAccountSessionStore:
    cli = make_fake_imbue_cloud_cli()
    cli.add_account(user_id=_USER_ID, email=_EMAIL)
    return make_session_store_for_test(tmp_path / "sessions", cli=cli)


def test_the_key_state_of_a_create_follows_the_accounts_master_password(tmp_path: Path) -> None:
    cli = make_fake_imbue_cloud_cli()
    cli.add_account(user_id=_USER_ID, email=_EMAIL)
    session_store = make_session_store_for_test(tmp_path / "sessions", cli=cli)

    assert account_key_state_for_create(session_store, _USER_ID) is AccountKeyState.DEFAULT

    protect_account_for_test(cli, InstallationPaths(data_dir=tmp_path / "sessions"), _USER_ID, _EMAIL)

    assert account_key_state_for_create(session_store, _USER_ID) is AccountKeyState.PROTECTED


def test_a_create_under_no_account_or_with_no_account_records_has_no_key_state(tmp_path: Path) -> None:
    session_store = _signed_in_session_store(tmp_path)
    session_store_without_records = MultiAccountSessionStore(
        data_dir=tmp_path / "no-records", cli=make_fake_imbue_cloud_cli()
    )

    assert account_key_state_for_create(session_store, "") is None
    assert account_key_state_for_create(None, _USER_ID) is None
    assert account_key_state_for_create(session_store_without_records, _USER_ID) is None


def test_a_create_that_raises_the_question_waits_until_not_now_is_recorded_for_its_account(tmp_path: Path) -> None:
    session_store = _signed_in_session_store(tmp_path)
    minds_config = MindsConfig(data_dir=tmp_path / "config")

    def is_awaiting(account_id: str) -> bool:
        return is_create_awaiting_master_password_answer(
            session_store, minds_config, account_id, LaunchMode.DOCKER, BackupProvider.IMBUE_CLOUD
        )

    assert is_awaiting(_USER_ID)

    minds_config.set_is_master_password_declined_for_local_backups("another-user", True)
    assert is_awaiting(_USER_ID)

    minds_config.set_is_master_password_declined_for_local_backups(_USER_ID, True)
    assert not is_awaiting(_USER_ID)


def test_a_create_that_raises_the_question_waits_on_an_app_that_keeps_no_answers(tmp_path: Path) -> None:
    assert is_create_awaiting_master_password_answer(
        _signed_in_session_store(tmp_path), None, _USER_ID, LaunchMode.LIMA, BackupProvider.API_KEY
    )


def test_a_create_that_raises_no_question_never_waits(tmp_path: Path) -> None:
    assert not is_create_awaiting_master_password_answer(
        _signed_in_session_store(tmp_path), None, _USER_ID, LaunchMode.IMBUE_CLOUD, BackupProvider.IMBUE_CLOUD
    )


def test_the_refusal_tells_an_agent_what_to_pass_on_to_the_user() -> None:
    message = MASTER_PASSWORD_REQUIRED_FOR_CREATE_MESSAGE

    assert "can be restored from another computer only if its account has a master password" in message
    assert "Settings > Accounts, in this account's card" in message
    assert "declines by creating such a workspace themselves once" in message
    assert "backup_provider CONFIGURE_LATER" in message
    assert "launch_mode IMBUE_CLOUD" in message
