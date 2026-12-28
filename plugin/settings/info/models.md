## models.bind
WHAT   Set the address for the model economics page server.

WHY    Choose which machines can open the page.

HOW    The default 127.0.0.1 serves only this machine.
       For 127.0.0.1, deck shows an scp command to copy the page.

GAIN   A network address lets another machine reach the page server.

COST   A network address exposes the page beyond this machine.

## models.keyCommand
WHAT   Set the command that prints the grader API key.

WHY    The grader needs that key to run grades.

HOW    Enter a command that prints the key.
       An empty or blank value leaves grades off.
       The grader uses the Batch API when the endpoint accepts it, else direct calls.

GAIN   A command supplies the key without storing its value in this row.

COST   Grades require the command to work.

## models.graderUrl
WHAT   Set the address the grader sends its calls to.

WHY    A proxy gateway can take the grader key on its own address only.

HOW    Enter an https address without /v1/messages.
       Empty: ANTHROPIC_BASE_URL, else https://api.anthropic.com.

COST   The server at this address gets the key and the graded text.
