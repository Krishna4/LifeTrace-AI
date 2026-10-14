import os
import re
import logging
import requests
from datetime import date
from typing import Any, Dict, List, Optional
from src.backend.database.sqlite import (
    get_personal_events,
    get_transactions,
    delete_personal_event,
    delete_transaction,
    update_personal_event_status,
    get_db_connection,
    DEFAULT_DB_PATH,
)
from src.backend.query.slm_router import route_query_slm
from src.backend.query.search_engine import execute_unified_search

logger = logging.getLogger(__name__)

TELEGRAM_API_BASE = "https://api.telegram.org"


def get_telegram_config() -> Dict[str, Optional[str]]:
    """Fetches Telegram bot token and default chat ID from environment."""
    return {
        "bot_token": os.environ.get("TELEGRAM_BOT_TOKEN", "").strip() or None,
        "default_chat_id": os.environ.get("TELEGRAM_CHAT_ID", "").strip() or None,
    }


def send_telegram_message(
    text: str,
    bot_token: Optional[str] = None,
    chat_id: Optional[str] = None,
    parse_mode: str = "Markdown",
) -> Dict[str, Any]:
    """
    Sends a message to a Telegram chat using the Telegram Bot API.
    """
    config = get_telegram_config()
    token = bot_token or config["bot_token"]
    target_chat_id = chat_id or config["default_chat_id"]

    if not token:
        logger.warning("Telegram notification skipped: TELEGRAM_BOT_TOKEN not configured.")
        return {"success": False, "error": "TELEGRAM_BOT_TOKEN not configured"}

    if not target_chat_id:
        logger.warning("Telegram notification skipped: TELEGRAM_CHAT_ID not configured.")
        return {"success": False, "error": "TELEGRAM_CHAT_ID not configured"}

    url = f"{TELEGRAM_API_BASE}/bot{token}/sendMessage"
    payload = {
        "chat_id": target_chat_id,
        "text": text,
        "parse_mode": parse_mode,
        "disable_web_page_preview": True,
    }

    try:
        response = requests.post(url, json=payload, timeout=10)
        res_data = response.json()
        if response.status_code == 200 and res_data.get("ok"):
            logger.info(f"✅ Telegram message successfully delivered to chat '{target_chat_id}'")
            return {"success": True, "message_id": res_data.get("result", {}).get("message_id")}
        else:
            # If Markdown parsing failed, retry as plain text
            if "can't parse entities" in res_data.get("description", "").lower():
                payload.pop("parse_mode", None)
                retry_res = requests.post(url, json=payload, timeout=10)
                if retry_res.status_code == 200:
                    return {"success": True, "message_id": retry_res.json().get("result", {}).get("message_id")}
            logger.error(f"❌ Telegram API Error: {res_data.get('description')}")
            return {"success": False, "error": res_data.get("description")}
    except Exception as e:
        logger.error(f"❌ Error dispatching Telegram message: {e}")
        return {"success": False, "error": str(e)}


def format_event_for_telegram(event: Dict[str, Any]) -> str:
    """Formats a single personal event for clean Telegram Markdown display."""
    cat = event.get("category", "DAILY_EVENT").upper()
    title = event.get("title", "Untitled Event")
    ev_date = event.get("event_date", str(date.today()))
    location = event.get("location")
    person = event.get("entity_person")
    details = event.get("details")

    icons = {
        "MEETING": "👥",
        "TRAVEL": "✈️",
        "HEALTH": "🏥",
        "DINING": "🍽️",
        "MILESTONE": "🏆",
        "REMINDER": "⏰",
        "DAILY_EVENT": "📌",
    }
    icon = icons.get(cat, "📌")

    lines = [f"{icon} *[{cat}]* *{title}*"]
    lines.append(f"📅 *Date:* `{ev_date}`")
    if location:
        lines.append(f"📍 *Location:* {location}")
    if person:
        lines.append(f"👤 *Person/With:* {person}")
    if details:
        lines.append(f"📝 *Details:* _{details}_")

    return "\n".join(lines)


def publish_event_to_telegram(
    event: Dict[str, Any],
    bot_token: Optional[str] = None,
    chat_id: Optional[str] = None,
) -> Dict[str, Any]:
    """Publishes an immediate Telegram notification for a newly logged event."""
    text = "🌱 *LifeTrace AI — New Event Logged:*\n\n" + format_event_for_telegram(event)
    return send_telegram_message(text, bot_token=bot_token, chat_id=chat_id)


def reconcile_transaction_with_events(
    tx_id: int,
    tx_type: str,
    entity_person: str,
    amount: float,
    currency: str = "INR",
    transaction_date: Optional[str] = None,
    notes: Optional[str] = None,
    username: str = "default_user",
    db_path: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Automatically reconciles a debit/transfer transaction against open bill reminders.
    If a matching bill is found, marks the reminder as 'PAID' with matched_tx_id.
    """
    if tx_type.upper() == "CREDIT" or not amount or amount <= 0:
        return {"matched": False}

    effective_db = db_path or DEFAULT_DB_PATH
    with get_db_connection(effective_db) as conn:
        cursor = conn.cursor()
        cursor.execute(
            """
            SELECT id, title, category, event_date, entity_person, details, status
            FROM personal_events
            WHERE username = ?
              AND (status IN ('PENDING', 'OVERDUE') OR status IS NULL)
              AND (
                category = 'REMINDER'
                OR LOWER(title) LIKE '%bill%'
                OR LOWER(title) LIKE '%due%'
                OR LOWER(title) LIKE '%emi%'
                OR LOWER(title) LIKE '%loan%'
                OR LOWER(title) LIKE '%card%'
                OR LOWER(title) LIKE '%insurance%'
                OR LOWER(details) LIKE '%due%'
                OR LOWER(details) LIKE '%bill%'
                OR LOWER(details) LIKE '%amount due%'
              )
            """,
            (username,),
        )
        pending_list = cursor.fetchall()

    if not pending_list:
        return {"matched": False}

    tx_entity = (entity_person or "").lower()
    tx_notes = (notes or "").lower()
    tx_amt = float(amount)

    stop_words = {"bank", "pvt", "ltd", "card", "in", "pay", "the", "bill", "payment", "transfer", "account", "self"}
    raw_tokens = re.findall(r"[a-z0-9]+", f"{tx_entity} {tx_notes}")
    tx_tokens = [t for t in raw_tokens if len(t) > 2 and t not in stop_words]

    best_match = None
    best_score = 0

    for rem in pending_list:
        score = 0
        rem_title = (rem["title"] or "").lower()
        rem_entity = (rem["entity_person"] or "").lower()
        rem_details = (rem["details"] or "").lower()
        rem_full = f"{rem_title} {rem_entity} {rem_details}"

        # 1. Token overlap
        matching_tokens = [t for t in tx_tokens if t in rem_full]
        if matching_tokens:
            score += 40 * len(matching_tokens)

        # 2. Amount match
        amt_strings = re.findall(r"[\d,]+(?:\.\d+)?", rem_full)
        numbers = []
        for s in amt_strings:
            try:
                numbers.append(float(s.replace(",", "")))
            except ValueError:
                pass

        exact_match = any(abs(n - tx_amt) < 0.5 for n in numbers)
        close_match = any(abs(n - tx_amt) <= max(1.0, tx_amt * 0.05) for n in numbers)

        if exact_match:
            score += 100
        elif close_match:
            score += 60

        if score >= 100 and score > best_score:
            best_score = score
            best_match = rem

    if best_match:
        update_personal_event_status(
            event_id=best_match["id"],
            status="PAID",
            matched_tx_id=tx_id,
            db_path=effective_db,
        )
        logger.info(f"✅ Auto-reconciled bill #{best_match['id']} ('{best_match['title']}') with Tx #{tx_id}")
        return {
            "matched": True,
            "reminder_id": best_match["id"],
            "reminder_title": best_match["title"],
            "matched_amount": tx_amt,
        }

    return {"matched": False}


def publish_daily_digest(
    username: str = "default_user",
    target_date: Optional[date] = None,
    bot_token: Optional[str] = None,
    chat_id: Optional[str] = None,
    db_path: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Fetches scheduled events, active habits, and auto-settled bills and sends a formatted briefing.
    """
    effective_db = db_path or DEFAULT_DB_PATH
    check_date = target_date or date.today()
    date_iso = check_date.isoformat()
    date_str = check_date.strftime("%A, %B %d, %Y")

    with get_db_connection(effective_db) as conn:
        cursor = conn.cursor()
        # 1. Today's scheduled non-recurring events
        cursor.execute(
            """
            SELECT * FROM personal_events
            WHERE username = ? AND event_date = ?
              AND (status IN ('PENDING', 'ACTIVE') OR status IS NULL)
            ORDER BY id ASC LIMIT 20
            """,
            (username, date_iso),
        )
        today_events = cursor.fetchall()

        # 2. Active Reminders & Daily Habits (excluding overdue/paid/expired)
        cursor.execute(
            """
            SELECT * FROM personal_events
            WHERE username = ?
              AND (status IN ('PENDING', 'ACTIVE') OR status IS NULL)
              AND (
                event_date >= ?
                OR event_date IS NULL
                OR LOWER(title) LIKE '%every day%'
                OR LOWER(title) LIKE '%daily%'
                OR LOWER(details) LIKE '%every day%'
                OR LOWER(details) LIKE '%daily%'
              )
            ORDER BY id ASC LIMIT 20
            """,
            (username, date_iso),
        )
        all_active = cursor.fetchall()
        today_ids = {e["id"] for e in today_events}
        reminders = [r for r in all_active if r["id"] not in today_ids]

        # 3. Auto-settled bills
        cursor.execute(
            """
            SELECT e.id, e.title, e.event_date, e.entity_person, e.details, t.amount, t.currency, t.transaction_date, t.id as tx_id
            FROM personal_events e
            JOIN transactions t ON e.matched_tx_id = t.id
            WHERE e.username = ? AND e.status = 'PAID'
            ORDER BY t.transaction_date DESC, e.id DESC LIMIT 5
            """,
            (username,),
        )
        auto_settled_bills = cursor.fetchall()

    if not today_events and not reminders and not auto_settled_bills:
        msg = (
            f"🌱 *LifeTrace AI Daily Agenda*\n"
            f"📅 *{date_str}* (User: `{username}`)\n\n"
            f"🎉 _No events or active reminders scheduled for today. Enjoy your day!_"
        )
    else:
        sections = [
            f"🌱 *LifeTrace AI Daily Agenda*\n📅 *{date_str}* (User: `{username}`)\n"
        ]

        if today_events:
            event_blocks = []
            for idx, ev in enumerate(today_events, 1):
                event_blocks.append(f"*{idx}.* " + format_event_for_telegram(dict(ev)))
            sections.append(f"🔔 *Today's Schedule ({len(today_events)}):*\n" + "\n\n".join(event_blocks))

        if auto_settled_bills:
            settled_lines = []
            for b in auto_settled_bills:
                amt = float(b["amount"] or 0)
                curr = b["currency"] or "INR"
                sym = "₹" if curr == "INR" else ("$" if curr == "USD" else f"{curr} ")
                settled_lines.append(f"• 💳 *{b['title']}* — {sym}{amt:,.2f} paid on `{b['transaction_date']}` _(Tx: #{b['tx_id']})_")
            sections.append(f"🎯 *Auto-Settled Bills ({len(auto_settled_bills)}):*\n" + "\n".join(settled_lines))

        if reminders:
            rem_lines = []
            for r in reminders:
                line = f"• (ID: `#{r['id']}`) ⏰ *{r['title']}*"
                if r["details"] and r["details"] != r["title"]:
                    line += f" — _{r['details']}_"
                rem_lines.append(line)
            sections.append(f"⏰ *Active Reminders & Daily Habits ({len(reminders)}):*\n" + "\n".join(rem_lines))

        sections.append("_Reply to this chat to ask questions or log new activities!_")
        msg = "\n\n".join(sections)

    res = send_telegram_message(msg, bot_token=bot_token, chat_id=chat_id)
    return {
        "date": date_iso,
        "events_count": len(today_events) + len(reminders),
        "delivery": res,
    }


def handle_telegram_update(update: Dict[str, Any], default_user: str = "default_user") -> Optional[Dict[str, Any]]:
    """
    Processes an incoming Telegram Webhook update payload.
    Supports slash commands (/today, /events, /expenses, /help) and natural language RAG queries.
    """
    message = (
        update.get("message") 
        or update.get("edited_message") 
        or update.get("channel_post") 
        or update.get("edited_channel_post")
    )
    if not message or "text" not in message:
        return None


    chat_id = str(message.get("chat", {}).get("id"))
    user_text = message.get("text", "").strip()
    sender_name = message.get("from", {}).get("first_name", default_user)

    logger.info(f"📨 Telegram message from '{sender_name}' ({chat_id}): '{user_text}'")

    # Command Handling
    if user_text.startswith("/start") or user_text.startswith("/help"):
        reply = (
            f"👋 *Hello {sender_name}! Welcome to LifeTrace AI.*\n\n"
            f"I am your personal intelligence ledger and assistant.\n\n"
            f"🎯 *Available Commands:*\n"
            f"• `/today` — View today's scheduled life events & agenda\n"
            f"• `/events` — Show your recent events & meetings\n"
            f"• `/expenses` — Show your recent transactions & expenses\n"
            f"• `/bills` — View active bills, due dates & auto-settled payments\n"
            f"• `/digest` — Send full today's agenda briefing\n"
            f"• `/delete <id>` — Delete event(s) (e.g. `/delete 8`, `/delete 8 and 7`, or _\"delete event 8 and 7\"_)\n"
            f"• `/delete_expense <id>` — Delete transaction(s) (e.g. `/delete_expense 2`)\n\n"
            f"💬 *Natural Language Queries:*\n"
            f"You can ask me anything directly, for example:\n"
            f"• _\"What meetings do I have today?\"_\n"
            f"• _\"How much did I pay Alex?\"_\n"
            f"• _\"Show my travel details\"_\n"
            f"• _\"Paid 500 rupees at Starbucks for coffee\"_ (automatically logged!)"
        )
        send_telegram_message(reply, chat_id=chat_id)
        return {"action": "help", "chat_id": chat_id}

    elif user_text.startswith(("/bills", "/reminders", "/dues")):
        today_str = date.today().isoformat()
        with get_db_connection() as conn:
            cursor = conn.cursor()
            cursor.execute(
                """
                SELECT * FROM personal_events 
                WHERE username = ? 
                  AND (status IN ('PENDING', 'OVERDUE') OR status IS NULL)
                  AND (category = 'REMINDER' OR LOWER(title) LIKE '%bill%' OR LOWER(title) LIKE '%due%')
                ORDER BY event_date ASC, id ASC LIMIT 20
                """,
                (default_user,),
            )
            pending_list = cursor.fetchall()

            cursor.execute(
                """
                SELECT e.id, e.title, e.event_date, e.entity_person, e.details, t.amount, t.currency, t.transaction_date, t.id as tx_id
                FROM personal_events e
                JOIN transactions t ON e.matched_tx_id = t.id
                WHERE e.username = ? AND e.status = 'PAID'
                ORDER BY t.transaction_date DESC, e.id DESC LIMIT 5
                """,
                (default_user,),
            )
            settled_list = cursor.fetchall()

        if not pending_list and not settled_list:
            reply = "⏰ *No active bill reminders or deadlines found!*\n\n_Tip: Forward or paste any bill SMS, or use `/remind <details>` to set one._"
            send_telegram_message(reply, chat_id=chat_id)
            return {"action": "bills", "pending_count": 0, "settled_count": 0}

        lines = []
        if pending_list:
            lines.append(f"⏰ *Active Bills & Deadlines ({len(pending_list)}):*\n")
            for r in pending_list:
                ev_date = r["event_date"]
                status_tag = ""
                if r["status"] == "OVERDUE" or (ev_date and str(ev_date) < today_str):
                    status_tag = " ⚠️ *(Overdue)*"
                elif ev_date and str(ev_date) == today_str:
                    status_tag = " 🚨 *(Due Today!)*"
                elif ev_date:
                    try:
                        d_obj = date.fromisoformat(str(ev_date))
                        diff_days = (d_obj - date.today()).days
                        status_tag = f" _(Due in {diff_days} day{'s' if diff_days != 1 else ''})_"
                    except Exception:
                        pass
                item_line = f"• (ID: `#{r['id']}`) ⏰ *{r['title']}*{status_tag}\n   📅 Due Date: `{ev_date or 'No Date'}`"
                if r["entity_person"]:
                    item_line += f" | Biller: *{r['entity_person']}*"
                if r["details"]:
                    item_line += f"\n   📝 _{r['details']}_"
                lines.append(item_line)
            lines.append("\n")

        if settled_list:
            lines.append(f"🎯 *Recently Auto-Settled Bills ({len(settled_list)}):*\n")
            for s in settled_list:
                amt = float(s["amount"] or 0)
                curr = s["currency"] or "INR"
                sym = "₹" if curr == "INR" else ("$" if curr == "USD" else f"{curr} ")
                lines.append(f"• ✅ (ID: `#{s['id']}`) *{s['title']}* — {sym}{amt:,.2f} paid on `{s['transaction_date']}` _(Tx: #{s['tx_id']})_")
            lines.append("\n")

        lines.append("_Tip: LifeTrace AI automatically analyzes your payments and marks bills as settled! No manual deletion needed._")
        reply = "\n".join(lines)
        send_telegram_message(reply, chat_id=chat_id)
        return {"action": "bills", "pending_count": len(pending_list), "settled_count": len(settled_list)}

    elif user_text.startswith("/today"):
        today = date.today()
        evs = get_personal_events(event_date=today, username=default_user, limit=10)
        if not evs:
            reply = f"📅 *No events scheduled for today* (`{today.isoformat()}`)."
        else:
            lines = [f"📅 *Today's Events ({today.isoformat()}):*"]
            for ev in evs:
                lines.append(f"• *[{ev.category}]* {ev.title} ({ev.location or 'No location'})")
            reply = "\n".join(lines)
        send_telegram_message(reply, chat_id=chat_id)
        return {"action": "today", "events_count": len(evs)}

    elif user_text.startswith("/events"):
        evs = get_personal_events(username=default_user, limit=10)
        if not evs:
            reply = "📅 *No personal events found in your ledger.*"
        else:
            lines = ["📅 *Recent Personal Life Events:*"]
            for ev in evs:
                lines.append(f"• *[{ev.category}]* {ev.title} — `{ev.event_date}`")
            reply = "\n".join(lines)
        send_telegram_message(reply, chat_id=chat_id)
        return {"action": "events", "events_count": len(evs)}

    elif user_text.startswith("/expenses"):
        txs = get_transactions(username=default_user, limit=10)
        if not txs:
            reply = "💰 *No financial transactions found in your records.*"
        else:
            lines = ["💰 *Recent Financial Transactions:*"]
            for tx in txs:
                lines.append(f"• *{tx.entity_person}:* ${tx.amount:.2f} {tx.currency} on `{tx.transaction_date}`")
            reply = "\n".join(lines)
        send_telegram_message(reply, chat_id=chat_id)
        return {"action": "expenses", "txs_count": len(txs)}

    elif user_text.startswith("/digest"):
        res = publish_daily_digest(username=default_user, chat_id=chat_id)
        return {"action": "digest", "result": res}

    # Delete Commands (/delete, /delete_event, /delete_expense) & Natural Language Deletions
    is_delete_cmd = user_text.startswith(("/delete", "/remove"))
    is_delete_nl = bool(
        re.search(r"\b(delete|remove|cancel|erase)\b", user_text, re.IGNORECASE)
        and (
            re.search(r"\b(event|events|expense|expenses|transaction|transactions|i['’]d|ids|id|#\d+|last|latest)\b", user_text, re.IGNORECASE)
            or re.search(r"\b(meeting|appointment|sync|doctor|dentist|flight|bill|coffee|lunch|dinner|hotel)\b", user_text, re.IGNORECASE)
        )
    )

    if is_delete_cmd or is_delete_nl:
        normalized = re.sub(r"\b(i['’]d|id['’]s|ids)\b", "id", user_text, flags=re.IGNORECASE)
        without_dates = re.sub(r"\b\d{4}-\d{2}-\d{2}\b", " ", normalized)
        raw_ids = [int(n) for n in re.findall(r"\b\d+\b", without_dates) if 0 < int(n) < 10000000]
        ids = list(dict.fromkeys(raw_ids))

        is_expense = bool(re.search(r"\b(expense|expenses|transaction|transactions|tx|spend|bill|coffee)\b", user_text, re.IGNORECASE)) or user_text.startswith(("/delete_expense", "/remove_expense"))

        if not ids:
            # Check for description / title based deletion
            search_phrase = re.sub(
                r"^/(?:delete|delete_event|delete_expense|delete_tx|delete_transaction|remove|remove_event|remove_expense)\b",
                "",
                user_text,
                flags=re.IGNORECASE
            )
            search_phrase = re.sub(
                r"\b(?:delete|remove|erase|cancel|discard|please|can you|my|the|event|events|expense|expenses|transaction|transactions)\b",
                " ",
                search_phrase,
                flags=re.IGNORECASE
            ).strip()
            search_phrase = re.sub(r"\s+", " ", search_phrase)

            if len(search_phrase) >= 2:
                if is_expense:
                    all_txs = get_transactions(username=default_user, limit=50)
                    matches = [
                        t for t in all_txs
                        if search_phrase.lower() in t.entity_person.lower()
                        or (t.notes and search_phrase.lower() in t.notes.lower())
                    ]
                    if len(matches) == 1:
                        t = matches[0]
                        delete_transaction(t.id)
                        reply = (
                            f"🗑️ *Found and deleted matching transaction (#{t.id}):*\n"
                            f"• *${t.entity_person}:* ${t.amount:.2f} {t.currency} on `{t.transaction_date}`"
                        )
                        send_telegram_message(reply, chat_id=chat_id)
                        return {"action": "delete", "target": "transaction", "deleted_ids": [t.id]}
                    elif len(matches) > 1:
                        lines = [f"• (ID: `#{t.id}`) *{t.entity_person}:* ${t.amount:.2f} {t.currency} on `{t.transaction_date}`" for t in matches[:5]]
                        reply = (
                            f"🔍 *Found {len(matches)} matching transactions for \"{search_phrase}\":*\n\n"
                            + "\n".join(lines)
                            + f"\n\n_Please specify which one to delete with `/delete_expense <id>` (e.g. `/delete_expense {matches[0].id}`)._"
                        )
                        send_telegram_message(reply, chat_id=chat_id)
                        return {"action": "delete_disambiguate", "matches": len(matches)}
                else:
                    all_evs = get_personal_events(username=default_user, limit=50)
                    matches = [
                        e for e in all_evs
                        if search_phrase.lower() in e.title.lower()
                        or (e.details and search_phrase.lower() in e.details.lower())
                        or (e.entity_person and search_phrase.lower() in e.entity_person.lower())
                        or (e.location and search_phrase.lower() in e.location.lower())
                    ]
                    if len(matches) == 1:
                        e = matches[0]
                        delete_personal_event(e.id)
                        reply = (
                            f"🗑️ *Found and deleted matching event (#{e.id}):*\n"
                            f"• *[{e.category}]* {e.title} (`{e.event_date}`)"
                        )
                        send_telegram_message(reply, chat_id=chat_id)
                        return {"action": "delete", "target": "event", "deleted_ids": [e.id]}
                    elif len(matches) > 1:
                        lines = [f"• (ID: `#{e.id}`) *[{e.category}]* {e.title} (`{e.event_date}`)" for e in matches[:5]]
                        reply = (
                            f"🔍 *Found {len(matches)} matching events for \"{search_phrase}\":*\n\n"
                            + "\n".join(lines)
                            + f"\n\n_Please specify which one to delete with `/delete <id>` (e.g. `/delete {matches[0].id}`)._"
                        )
                        send_telegram_message(reply, chat_id=chat_id)
                        return {"action": "delete_disambiguate", "matches": len(matches)}

                reply = f"ℹ️ *No matching record found for \"{search_phrase}\" in your ledger.*\n\n_Tip: Type /events or /expenses to view your entries and IDs._"
                send_telegram_message(reply, chat_id=chat_id)
                return {"action": "not_found", "query": search_phrase}

            target_label = "transaction" if is_expense else "event"
            example_cmd = "/delete_expense 2" if is_expense else "/delete 8"
            example_desc = "delete Starbucks expense" if is_expense else "delete meeting with Alex"
            reply = (
                f"⚠️ *Please specify which {target_label} ID or description to delete:*\n"
                f"• By ID: `{example_cmd}` or _\"delete {target_label} 8 and 7\"_\n"
                f"• By Name: _\"{example_desc}\"_\n"
                f"• Type `/{'expenses' if is_expense else 'events'}` to view recent entries with IDs."
            )
            send_telegram_message(reply, chat_id=chat_id)
            return {"action": "delete_help", "target": target_label}

        deleted_ids = []
        for item_id in ids:
            if is_expense:
                success = delete_transaction(item_id)
            else:
                success = delete_personal_event(item_id)
            if success:
                deleted_ids.append(item_id)

        target_name = "Transaction" if is_expense else "Event"
        if deleted_ids:
            reply = f"🗑️ *Deleted {len(deleted_ids)} {target_name}{'s' if len(deleted_ids) > 1 else ''} from your records:*\n"
            reply += "\n".join([f"• ID `#{i}`" for i in deleted_ids])
            missing_ids = [i for i in ids if i not in deleted_ids]
            if missing_ids:
                reply += f"\n\n⚠️ _Note: {target_name} ID{'s' if len(missing_ids) > 1 else ''} {', '.join([f'#{i}' for i in missing_ids])} were not found._"
        else:
            reply = f"⚠️ *{target_name} ID{'s' if len(ids) > 1 else ''} {', '.join([f'#{i}' for i in ids])} not found in your records.*"

        send_telegram_message(reply, chat_id=chat_id)
        return {"action": "delete", "target": target_name.lower(), "deleted_ids": deleted_ids}

    # Natural Language Processing via Query Router & Unified Search
    try:
        route = route_query_slm(user_text)
        search_res = execute_unified_search(user_text, route, username=default_user)
        answer = search_res.get("answer") or "I could not find relevant information in your records."

        reply = f"🌱 *LifeTrace AI:*\n\n{answer}"
        send_telegram_message(reply, chat_id=chat_id)
        return {"action": "query", "route": route.target_engine, "chat_id": chat_id}
    except Exception as e:
        logger.error(f"Error handling Telegram natural language query: {e}")
        send_telegram_message(f"⚠️ Error answering your request: {e}", chat_id=chat_id)
        return {"action": "error", "error": str(e)}
