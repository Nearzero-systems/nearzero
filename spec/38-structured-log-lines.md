# 38. Structured log lines (2026-12-15)

The owner's request after 1.4.3, with a screenshot of an app's Logs: the app logs with pino, one JSON object a line, and each line showed as raw JSON wrapping over three or four lines (`{"level":30,"time":…,"req":{"id":…,"method":"GET","url":"/api/threads"},"res":{"statusCode":304},"responseTime":761,"msg":"request completed"}`). They asked for the logs to read better, the way 32.32 made coloured output readable.

## 38.1 What a structured line shows

A line is read as structured when its text (after Docker's timestamp and any colour codes) is one JSON object with a message, a level, a request or an error in it. Anything else stays the text it was (32.32), so plain output, a JSON line cut off mid-write, an array or an object with none of those keys is drawn as before.

A structured line is one row in three columns: the short time (32.32), the level, then the rest, which wraps within its own column. In a box that holds structured lines, plain lines leave the level's column empty, so every line's text starts at the same place. On phones (under 640px) a row instead runs on over the box's whole width, time and level first, and wraps to the left edge, plain lines too, so no line is squeezed into a narrow column beside the time.

The level, then the rest, separated by spaces:

- **Level**, as a short word in capitals: TRACE, DEBUG, INFO, WARN, ERROR, FATAL. INFO is blue, TRACE and DEBUG faint, WARN amber, ERROR and FATAL red. pino and bunyan's numbers (10 to 60) and every logger's own words (`warning`, `dpanic`, `CRITICAL`, Google Cloud's `severity`, Elastic's `log.level`) map to these six.
- **The request**, when the line is about one: the method, the path, the status in the request log's colours (2xx green, 3xx blue, 4xx amber, 5xx red) and the time taken ("761 ms", "22.2 s"; a duration the app wrote with its unit, such as zap's `"1.204ms"`, is shown as written). It is a request when it has a method and a path, or a status (100 to 599) with either.
- **The message** (`msg`, `message`, structlog's `event`, Serilog's `@m`). On a request's line it is dim, since it is mostly "request completed".
- **The error**, in red, as its type and message ("TypeError: Cannot read properties of undefined").
- **Up to four short fields**, dim `key=` then the value ("port=4000", "table=threads"), each cut at 80 characters. Left off: the fields every line repeats (pid, hostname, name, service, app, env, logger, caller, version and Elastic's `ecs.*`, `process.*`, `log.*`), the request and response objects, a request's id, and the fields already shown.

Error and warning lines get the 32.32 marker from their level, so a pino line at 50 is marked, which 32.32's text rules missed. A line with an error and no level is marked as an error. A JSON line with no Docker timestamp before it (a build log) takes its own time from `time`, `timestamp`, `ts`, `@timestamp` or `@t` (ISO text, epoch milliseconds or epoch seconds).

## 38.2 Every field

Clicking a row (or Enter on it) opens it at once (no height animation): every field of the object, flattened with dots (`req.id`, `res.statusCode`, `err.stack`), in the app's order, one per line in two columns, with a 1px line beside them, starting under the row's text (on phones at the left edge, names at most 40% of the width). The opened row keeps a faint fill. A stack keeps its line breaks. Clicking again closes it. The row is a native disclosure, so it works from the keyboard and a screen reader names it.

Nothing else changes: search still matches the line as the app wrote it, and Copy and Download give the lines as written, JSON included.

The same applies in every log box that draws lines (32.32): a service's Logs, a project's App output, the Compose page's logs, build and deploy logs and server setup logs.

## 38.3 The Logs toolbar

The owner asked for more after seeing 38.1 ("still can be improved"). The toolbar of a service's Logs, a project's App output and the Compose page's logs is now one toolbar, in the look of the Requests view's (spec 21.14), and the box is taller.

- **Search** comes first and takes the room left, as on Requests. It still searches on the server, as the app wrote the lines.
- **Show** takes the place of the line count and the "Since" date (the browser's own date box): Last 100 lines (the default), Last 500 lines, Last 1,000 lines, Last 15 minutes, Last hour, Last 24 hours, Last 7 days, and Everything since it started. A window asks for every line since its start.
- **Level filter**: All, Errors and Warnings, in the range group's look, each of the last two with how many such lines the box holds (red or amber when there are any). It only shows or hides lines already in the box; with none it says "No errors in the lines shown." (or warnings).
- **Live**: a dot and a word, green "Live" while the stream is open, amber "Reconnecting", grey "Ended" when the stream finished, red "Disconnected". "Connecting…" no longer takes a status line.
- **Copy and Download** are icon buttons with no box (21.5), named "Copy the log" and "Download the log".
- **The box** is most of the window: 70% of its height, between 20rem and 44rem (it was at most 32rem).
- **Jump to latest**: scrolled up, a flat button under the box at the right (never over a line) says "Jump to latest", or "12 new lines" when lines came since. It scrolls back down and goes away; reaching the bottom by hand does the same.
- **Phones**: the search on its own line, then Show and the level filter, then the rest.
- **Compose**: the same toolbar along the top of the box once a container is picked, in the theme's colours (it kept a terminal's light text from when the box was dark, which read poorly on the light box).

**Acceptance (38)**

- Unit tests: pino request, aborted and error lines; the six levels from numbers and words; winston, zap, Google Cloud, Elastic and structlog shapes; a duration with its unit; request ids off the line and long values cut; lines that aren't structured staying text; an error with no level marked.
- Unit tests: Show's choices as the stream's line count and start.
- A browser check streams pino lines from a pretend runner: no raw JSON on any row, the words in order ("INFO GET /api/projects 304 445 ms request completed"), the 5xx and the error marked, a plain line drawn as before, a clicked row listing `req.id` and the error's stack, a plain line's text, a row's text and its fields starting at the same place, the level counts and filter, Show's default, the live dot and Jump to latest. Light, dark and dusk at 375 and 1280px.
