# Work statistics

The orchestrator keeps a work log of the time that you work in [threads](threads.md). The statistics page shows this
log for a day, a week or a month. Use it to find out on which projects you worked, for example to book your hours.

## Work sessions

A work session is a period in which you work in one thread. These actions count as work:

- You send a prompt or a steering message.
- You answer a permission request.
- You cancel a turn.
- You change the mode, the model or another option of the thread.
- You type in the [terminal](terminal.md) of the box.
- You use the [review](review.md) of the box.

When you open a thread or read its history, the orchestrator does not count this as work.

The terminal and the review have no thread. Their actions go to the thread of the box with the newest work session. If
the box has no work session, they go to the thread that was active last. If the box has no thread, they go to a session
without a thread.

The first action in a thread starts a session. Each next action extends it. If more than 15 minutes pass without an
action, the session ends, and the next action starts a new session. The duration of a session is the time from its first
to its last action. A session counts at least 5 minutes, so that a single prompt also shows as work.

Agent work between two of your actions in one session counts. For example, you send a prompt at 10:00, the agent works
until 10:10, and you answer at 10:13. The session lasts 13 minutes. Agent work after your last action does not count.

Sessions of different threads can overlap in time. Each session counts with its full duration, so the total of a day can
be more than the hours of the day.

A session also records:

- the name of the box and the title of the thread
- the agent of the thread
- the first line of each prompt and of each steering message, up to 20 lines
- the tokens of the turns that you started in the session: input, output, cache reads and cache writes

The orchestrator reads the tokens from the answer of the agent to each prompt. A turn that ends after its session has
ended still adds its tokens to that session.

## Statistics page

Select the chart icon in the header of the box list to open the statistics page.

- Select **Day**, **Week** or **Month** for the length of the period. A week starts on Monday.
- Use the arrows to go to the previous or the next period.
- Select **By box** or **By thread** to group the sessions.

The page shows the total time, the number of sessions and the tokens of the period. Below the total, it shows one entry
for each box or thread, with the most time first. Select an entry to see its sessions, with their times, the agent, the
tokens and the prompt lines.

The page uses the time zone of your browser. A session belongs to the day on which it started.

## Retention

The orchestrator deletes a session when its last action is older than `WORK_LOG_DAYS` days (default 90). A session
stays when you delete its box or its thread.

In [multi-user mode](users.md), the session belongs to the owner of the box, and each user sees only their own
sessions.
