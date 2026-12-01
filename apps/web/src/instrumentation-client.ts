import { z } from 'zod'

// zod reaches the browser through @moi/escrow's records and registry. The first time an object schema parses,
// zod 4 tries new Function to build a faster parser. The site policy has no 'unsafe-eval', so the browser
// refuses it and files a violation report on every page, even though zod catches the refusal and carries on.
// Next runs this file before any page code, so every schema is built without that attempt. Every zod 4 copy
// reads this setting from one global, so it also reaches the copy @moi/escrow brings.
z.config({ jitless: true })
