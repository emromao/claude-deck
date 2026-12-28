# Third-party code

## claude-pro-kit

The economy section ports code from claude-pro-kit by Vedant Andhale
(https://github.com/VedantAndhale/claude-pro-kit), commit `e4763cf`, under the MIT License below.
Each ported file starts with a line that names its plugin and this file.

- `hooks/cmd-diet.ts` and `tests/cmd-diet.test.ts` ← `plugins/cmd-diet`

`plugins/cache-clock` is an idea source only: the cold-send guard asks before a send in its way; no code of it is copied.

```
MIT License

Copyright (c) 2026 Vedant Andhale

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## unbash

The Bash guards read a command with unbash by Lars Kappert
(https://github.com/webpro-nl/unbash), version `6.0.4` from npm, under the ISC License below. The
package names no git commit: `hooks/vendor/unbash/VERSION` holds the tarball integrity. The files
are copied unchanged.

- `hooks/vendor/unbash/*.js` and `hooks/vendor/unbash/*.d.ts` ← the package's `dist/`, without the printer
- `hooks/bash-parse.ts` imports it

To update: copy the new package's `LICENSE` and the same `dist/` files over the folder, and rewrite `VERSION`
from the package's npm metadata. Then run `sha256sum LICENSE *.js *.d.ts > SHA256SUMS` in the folder: the
shell tests check the files against that list, so a local edit fails them.

```
ISC License

Copyright (c) Lars Kappert

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY
AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
PERFORMANCE OF THIS SOFTWARE.
```
