# Leon chat: one message for several questions

Kevin, 15 Dec 2026: "this last exchange with the three questions is too spammy." For the running dashboard idea Leon sent
three separate questions, a "tap your answers" preamble, a "Got it… one question left" after each tap and a final
summary: about 8 messages for 3 answers. This note picks a format and says what was built (BULLPEN-183).

## What makes the noise

1. **Each question is its own message.** `ask_kevin` takes one question, so three questions are three messages and three pings.
2. **Preambles.** Leon adds a message saying he asked.
3. **Per-tap acknowledgements.** Every tap starts a Leon turn, and every turn Kevin starts ends in a reply that is sent.

## Options

![All options and today's flow, desktop](options-desktop.png)

### A. One message steps through the questions (chosen)

![Option A, phone](option-a-phone.png)

One Telegram message shows question 1 with its buttons and "1 of 3". A tap edits the *same* message to question 2, with
the answers so far ticked above it and a Back button. After the last tap it becomes a one-line summary with no buttons.
Leon hears nothing until the end, then gets every answer in one message.

- Good: one ping; the phone shows one question at a time, so buttons stay big; Back is cheap (code replays the taps).
- Cost: Kevin cannot see question 3 before answering question 1. Fine for 2-5 short questions; the title says what they are about.

### B. One form with all questions at once

![Option B, phone](option-b-phone.png)

One message lists every question with a grid of numbered buttons ("1: Just me"); each tap ticks that line.

- Good: everything visible at once; any order.
- Cost: 6-12 small buttons whose labels have to carry the question number, so labels get cut on a phone; changing an
  answer needs more buttons. Telegram's 64-byte button data and label widths make this fragile past 3 questions.

### C. Keep separate messages, drop the acknowledgements

![Option C, phone](option-c-phone.png)

- Good: smallest change.
- Cost: still 3 messages and 3 pings. Fixes only half the complaint.

**Pick: A**, plus the "no acknowledgement" and "no preamble" rules from C, which apply to every question. Not a real
trade-off for Kevin: A is what the ticket describes and B is strictly harder to read on a phone.

### Before

![Today's flow, phone](before-phone.png)

## Mock of the message states (option A)

```
Running dashboard · 1 of 3                 ← sent (one ping)
Who uses it?
[ Just me ] [ Club ]

Running dashboard · 2 of 3                 ← same message, edited on tap
✓ Who uses it? Just me
Where do runs come from?
[ Strava ] [ Typed in ] [ ← Back ]

Running dashboard · 3 of 3
✓ Who uses it? Just me
✓ Where do runs come from? Strava
Keep history?
[ Yes ] [ No ] [ ← Back ]

✓ Running dashboard: Just me · Strava · Yes   ← final state, no buttons; Leon says nothing unless he did something
```

## What was built

- **`ask_kevin_series`** (Leon tool): a title and 2-5 questions, each with 2-4 options. Stored as one `ask` event; the
  message is one `question` notice, so it is **one item in Kevin's decision queue** (BULLPEN-174) and waits there like
  any question when Kevin is not chatting. `deliver: each` hands Leon each answer as it comes, for the rare case he must
  act before the next question; the default hands him all answers in one message after the last tap.
- **Stepping in code** (`src/messaging/ask-series.ts`): buttons carry `aqs:<ask>:<step>:<option|back>`. Each tap is
  recorded as an `answer` event; the answers are replayed from those, so a double tap or an old step's button does
  nothing. Leon is not woken between steps.
- **Edit fallback** (`Notifier.replace`): if Telegram refuses the edit, the old message is deleted (best effort) and the
  step is sent as a new message; the notice and queue item move to the new message id, and later taps step that one.
- **No acknowledgement**: a turn started by a tap may end with `NO_REPLY`, and then nothing is sent. Only tapped turns
  can be silent: anything Kevin types still always gets a reply. The answers message tells Leon to reply `NO_REPLY`
  unless he did something or needs more.
- **Persona**: several questions at once go in one `ask_kevin_series`; a question message stands alone (no "I sent you
  questions"); after a tap that needs nothing, `NO_REPLY`. A new prototype idea's questions use one series.

Ticket questions (`ask_kevin` with `ticket`) stay single questions: their answers move tickets in code, one per ask.
