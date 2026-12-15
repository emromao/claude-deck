## status.cacheWarnMin
WHAT   Set when the warm-cache status changes to yellow.

WHY    Yellow warns that the current cache expiry is near.

HOW    The default is 10 minutes left before cache expiry.
       The cache item's countdown turns yellow at the threshold.

BEFORE With 11 minutes left and threshold 10, the cache item stays dim.
AFTER  With 10 minutes left, it turns yellow.

## status.drop
WHAT   Set which status items disappear first when the terminal is narrow.

WHY    Keep important items visible when the whole line cannot fit.

HOW    Enter item keys separated by spaces; the first drops first.
       The default is cache usage5h usage7d cost.
       Deck drops them in that order, then left-side items from the end, until it fits.

BEFORE A line that fits keeps all 4 default drop-list items when present.
AFTER  If removing 1 item makes it fit, cache disappears first.

GAIN   You control which items give up space first.

COST   Dropped items stay hidden until the line has enough space again.

## status.warnPct
WHAT   Set the percentage where the status line changes from dim to yellow.

WHY    Lower it to get an earlier warning for usage, CPU or RAM.

HOW    Deck writes status.warnPct as warnPct in statusline.env.
       The status line reads it on its next draw.
       Enter a whole number below Red from %, or clear the field for 50%.

SEE    Red from %

## status.alertPct
WHAT   Set the percentage where the status line changes from yellow to red.

WHY    Use red to flag high usage, CPU or RAM at a glance.

HOW    Deck writes status.alertPct as alertPct in statusline.env.
       The status line reads it on its next draw.
       Enter a whole number above Yellow from %, or clear the field for 80%.

SEE    Yellow from %

