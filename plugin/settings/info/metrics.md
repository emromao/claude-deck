## metrics.debugLog
WHAT   On saves the metrics line and its source values as JSON lines.

WHY    Compare what the metrics line showed with the values deck used to build it.

HOW    Deck checks metrics.debugLog at the end of each recorded turn.
       It appends 1 record to the session log, except on turns from peer messages.
       Off is the default. It stops new entries without clearing existing logs.

COST   Logs use disk space. Past 4 MiB, deck keeps the newest 5000 lines.

