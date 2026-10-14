import pytest
from datetime import date
from unittest.mock import patch, MagicMock
from src.backend.services.telegram_service import (
    format_event_for_telegram,
    publish_event_to_telegram,
    publish_daily_digest,
    handle_telegram_update,
    send_telegram_message,
)
from src.backend.database.sqlite import init_db, create_personal_event
from src.backend.models.pydantic_schemas import PersonalEventCreate


def test_format_event_for_telegram():
    event = {
        "title": "Dentist Checkup",
        "category": "HEALTH",
        "event_date": "2026-09-05",
        "location": "Apollo Clinic",
        "entity_person": "Dr. Rao",
        "details": "Routine scaling and cleaning.",
    }
    msg = format_event_for_telegram(event)
    assert "[HEALTH]" in msg
    assert "Dentist Checkup" in msg
    assert "Apollo Clinic" in msg
    assert "Dr. Rao" in msg
    assert "Routine scaling" in msg


@patch("src.backend.services.telegram_service.requests.post")
def test_send_telegram_message(mock_post):
    mock_post.return_value.status_code = 200
    mock_post.return_value.json.return_value = {"ok": True, "result": {"message_id": 12345}}

    res = send_telegram_message("Hello Test", bot_token="fake-token", chat_id="123456")
    assert res["success"] is True
    assert res["message_id"] == 12345


@patch("src.backend.services.telegram_service.send_telegram_message")
def test_publish_daily_digest(mock_send, tmp_path):
    test_db = str(tmp_path / "test_tg.db")
    init_db(test_db)

    ev = PersonalEventCreate(
        title="Sprint Sync Meeting",
        category="MEETING",
        event_date=date.today(),
        location="Google Meet",
        entity_person="Team",
        details="Quarterly planning",
        username="test_user",
    )
    create_personal_event(ev, db_path=test_db)

    mock_send.return_value = {"success": True, "message_id": 999}

    res = publish_daily_digest(username="test_user", bot_token="mock-token", chat_id="123", db_path=test_db)
    assert res["events_count"] >= 1
    assert res["delivery"]["success"] is True



@patch("src.backend.services.telegram_service.send_telegram_message")
def test_handle_telegram_webhook_commands(mock_send):
    mock_send.return_value = {"success": True}

    # /today command
    update_today = {
        "message": {
            "chat": {"id": 12345},
            "text": "/today",
            "from": {"first_name": "Alice"},
        }
    }
    res = handle_telegram_update(update_today, default_user="test_user")
    assert res is not None
    assert res["action"] == "today"

    # /help command
    update_help = {
        "message": {
            "chat": {"id": 12345},
            "text": "/help",
            "from": {"first_name": "Alice"},
        }
    }
    res_help = handle_telegram_update(update_help, default_user="test_user")
    assert res_help is not None
    assert res_help["action"] == "help"

    # Channel post
    update_channel = {
        "channel_post": {
            "chat": {"id": -100123456789},
            "text": "/today",
        }
    }
    res_chan = handle_telegram_update(update_channel, default_user="test_user")
    assert res_chan is not None
    assert res_chan["action"] == "today"


@patch("src.backend.services.telegram_service.delete_personal_event")
@patch("src.backend.services.telegram_service.send_telegram_message")
def test_handle_telegram_deletion_natural_language(mock_send, mock_del_ev):
    mock_send.return_value = {"success": True}
    mock_del_ev.return_value = True

    # Natural language with mobile autocorrect "I'd"
    update_nl = {
        "message": {
            "chat": {"id": 12345},
            "text": "delete event I'd 8 and 7",
            "from": {"first_name": "User"},
        }
    }
    res = handle_telegram_update(update_nl, default_user="test_user")
    assert res is not None
    assert res["action"] == "delete"
    assert res["target"] == "event"
    assert res["deleted_ids"] == [8, 7]
    assert mock_del_ev.call_count == 2


@patch("src.backend.services.telegram_service.delete_transaction")
@patch("src.backend.services.telegram_service.send_telegram_message")
def test_handle_telegram_expense_deletion(mock_send, mock_del_tx):
    mock_send.return_value = {"success": True}
    mock_del_tx.return_value = True

    # Slash command with multiple IDs
    update_cmd = {
        "message": {
            "chat": {"id": 12345},
            "text": "/delete_expense 2 and 3",
            "from": {"first_name": "User"},
        }
    }
    res = handle_telegram_update(update_cmd, default_user="test_user")
    assert res is not None
    assert res["action"] == "delete"
    assert res["target"] == "transaction"
    assert mock_del_tx.call_count == 2


@patch("src.backend.services.telegram_service.get_personal_events")
@patch("src.backend.services.telegram_service.delete_personal_event")
@patch("src.backend.services.telegram_service.send_telegram_message")
def test_handle_telegram_delete_by_description(mock_send, mock_del_ev, mock_get_ev):
    mock_send.return_value = {"success": True}
    mock_del_ev.return_value = True

    mock_ev = MagicMock()
    mock_ev.id = 42
    mock_ev.title = "Dentist Appointment"
    mock_ev.category = "HEALTH"
    mock_ev.event_date = date.today()
    mock_ev.details = "Teeth cleaning"
    mock_ev.entity_person = "Dr. Smith"
    mock_ev.location = "Clinic"
    mock_get_ev.return_value = [mock_ev]

    update_desc = {
        "message": {
            "chat": {"id": 12345},
            "text": "delete dentist appointment",
            "from": {"first_name": "User"},
        }
    }
    res = handle_telegram_update(update_desc, default_user="test_user")
    assert res is not None
    assert res["action"] == "delete"
    assert res["target"] == "event"
    assert res["deleted_ids"] == [42]
    mock_del_ev.assert_called_once_with(42)


def test_reconcile_transaction_with_events(tmp_path):
    from src.backend.services.telegram_service import reconcile_transaction_with_events
    from src.backend.database.sqlite import get_personal_events

    test_db = str(tmp_path / "test_reconcile.db")
    init_db(test_db)

    # 1. Create a pending bill reminder
    ev = PersonalEventCreate(
        title="Axis Bank Credit Card Bill Due",
        category="REMINDER",
        event_date=date(2026, 10, 15),
        entity_person="Axis Bank",
        details="Amount Due: ₹4,599.50",
        username="test_user",
        status="PENDING",
    )
    created = create_personal_event(ev, db_path=test_db)
    assert created.status == "PENDING"

    # 2. Simulate debit transaction matching the bill
    rec_res = reconcile_transaction_with_events(
        tx_id=999,
        tx_type="TRANSFER",
        entity_person="Axis Bank",
        amount=4599.50,
        currency="INR",
        username="test_user",
        db_path=test_db,
    )
    assert rec_res["matched"] is True
    assert rec_res["reminder_id"] == created.id

    # 3. Verify event is now marked PAID with matched_tx_id
    updated_events = get_personal_events(username="test_user", db_path=test_db)
    matched = next(e for e in updated_events if e.id == created.id)
    assert matched.status == "PAID"
    assert matched.matched_tx_id == 999


@patch("src.backend.services.telegram_service.send_telegram_message")
def test_handle_telegram_bills_command(mock_send):
    mock_send.return_value = {"success": True}

    update_bills = {
        "message": {
            "chat": {"id": 12345},
            "text": "/bills",
            "from": {"first_name": "Alice"},
        }
    }
    res = handle_telegram_update(update_bills, default_user="test_user")
    assert res is not None
    assert res["action"] == "bills"

