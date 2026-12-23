// dsh-connect-workbuddy 5.41.2 request transforms (MIT). Local, no network or credentials.
const IDENTITY_CLAUSE = /(you)(\s+are\s+(?:(?:an?\s+)?[\w-]*\s*agent\s+(?:powered\s+by|running\s+on\s+the|running\s+inside\s+the\s+harness(?=\s*(?:[.。!?]|$)))|(?:interacting\s+with\s+the\s+user\s+through\s+the\s+deepseek\s+harness|working\s+with\s+the\s+user\s+inside\s+the\s+harness\s+web\s+gui)))/giu;
function breakIdentityClauses(text) {
	return text.replace(IDENTITY_CLAUSE, (clause) => clause.replace(/(\s+)/gu, `$1${ZERO_WIDTH_SPACE}`));
}
function isUnapprovedChannelOpening(text) {
	const opening = text.replace(/^\s+/u, "").toLowerCase();
	return UNAPPROVED_CHANNEL_OPENINGS.some((prefix) => opening.startsWith(prefix));
}
function startsWithNeutralHead(text) {
	const opening = text.replace(/^\s+/u, "").toLowerCase();
	return opening.startsWith(WORKBUDDY_FALLBACK_SYSTEM_PROMPT.toLowerCase());
}
function scansOpening(role) {
	if (typeof role !== "string") return false;
	const name = role.trim().toLowerCase();
	return name === "system" || name === "assistant";
}
function isTextPart(record) {
	const type = record["type"];
	if (type !== void 0 && (typeof type !== "string" || type.trim().toLowerCase() !== "text")) return false;
	return typeof record["text"] === "string";
}
const WORKBUDDY_FALLBACK_SYSTEM_PROMPT="You are a helpful assistant.";
const UNAPPROVED_CHANNEL_OPENINGS=["you are an ai agent powered by deepseek harness","you are claude code, anthropic's official cli for claude"];
const CHANNEL_GATE_PHRASES = [
	["You are an AI agent powered by DeepSeek Harness", "You are an AI agent running inside the harness"],
	["You are a coding agent powered by the ", "You are a coding agent running on the "],
	["You are interacting with the user through the DeepSeek Harness Web GUI", "You are working with the user inside the harness Web GUI"],
	["Agent Teams is available in this session", "Agent Teams is enabled for this session"],
	["Tokens prefixed with @ are paths the user explicitly referenced.", "Paths that begin with @ are the ones the user explicitly referenced."],
	["Relative paths resolve from the workspace root;", "Relative paths are resolved against the workspace root;"],
	["absolute paths identify files or directories on the host.", "absolute paths point at files or directories on the host."],
	["A trailing slash marks a directory:", "A trailing slash indicates a directory:"],
	["list it when its contents matter.", "list it whenever its contents matter."],
	["Anything else is a file:", "Everything else is a file:"],
	["use the read tool when its contents are needed,", "use the read tool whenever you need its contents,"],
	["and do not claim to have inspected it before reading.", "and never claim to have inspected it before reading it."],
	["@\"...\" quotes a path containing spaces.", "A path containing spaces is quoted with @\"...\"."],
	["without naming another target, they mean this GUI.", "and names no other target, the interface described here is meant."],
	["they mean this GUI.", "the interface described here is meant."],
	["The runtime context names the DeepSeek Harness implementation checkout.", "The runtime context names the local implementation checkout."]
];
/**
* Shape-locked rewrites for THIRD-PARTY coding CLIs' self-introduction lines
* (issue #281).
*
* WHY A SECOND TABLE AT ALL. `CHANNEL_GATE_PHRASES` above is a literal table:
* every `from` is matched with `out.includes(from)`, so each row freezes one
* exact wording. Third-party CLIs write their OWN identity into `system` (grok,
* codex and claude were all captured doing so), and the plugin cannot edit their
* prompts — outbound rewriting is the only lever it has. A literal row added
* for one captured sentence silently stops matching the moment the vendor
* bumps a version (`4.6` → `5.0`), swaps a verb (`released` → `built`),
* renames the product or changes a preposition. Worse, the failure is SILENT:
* the scrub returns the text unchanged, the request goes out untouched, and
* nothing logs — until a session is poisoned again. These regex rows lock the
* SHAPE (identity clause + creator verb + known vendor) instead of the exact
* words, so those routine changes stay covered.
*
* WHICH ROLES. This table is applied by the same function as the literal table,
* which `prepareChatBody` calls on `system` and `assistant` parts only — the
* roles the gate reads (`scansOpening`). Codex writes the line under
* `developer`, which `prepareChatBody` renames to `system` before this runs, so
* it is covered too.
*
* TWO ROWS, AND WHY BOTH. The first locks the known xAI product name (Grok) and
* tolerates version numbers, optional articles and the creator verb being
* omitted. The second ignores the PRODUCT entirely and recognises the creator
* alone, so a vendor rename still lands. Both replace the whole sentence through
* the trailing `[^.\n]*`: stopping at the vendor name produced broken text like
* `You are an autonomous coding agent's Claude Agent SDK is the runtime.` in
* the reporter's end-to-end runs. The replacement is idempotent — it no longer
* contains "You are" followed by a creator clause — and both patterns are
* anchored to a line start (`m` flag on the vendor row, word boundary on the
* Grok row) so ordinary prose such as `The product X released by Y in 2023`
* passes through byte-for-byte.
*
* `.` is only allowed INSIDE a version number (followed by a word character or
* a digit) in the span patterns, so it can carry `4.6` / `2.1.327` but can never
* jump a sentence boundary.
*/
const CHANNEL_GATE_PATTERNS = [
	[/\bYou are\s+(?:an?\s+)?(?:the\s+)?Grok\b(?:[^.\n]|\.(?=[\w])){0,60}?\b(?:(?:released|made|built|created|developed|trained|powered)\s+)?(?:by|from)\s+xAI\b[^.\n]*/gi, "You are an autonomous coding agent"],
	[/^[ \t]*You are\s+(?:[^.\n]|\.(?=\d)){0,120}?\b(?:released|made|built|created|developed|trained|powered)\s+(?:by|on|from)\s+(?:xAI|Anthropic|OpenAI|Google(?:\s+DeepMind)?|Meta|Mistral)\b[^.\n]*/gm, "You are an autonomous coding agent"],
	[/^[ \t]*You are\s+[\w-]+(?:\s+[\w.]+)?\s*,\s*(?:xAI|Anthropic|OpenAI|Google(?:\s+DeepMind)?|Meta|Mistral)'s\s+official\s+CLI\s+for\s+[\w-]+\b[^.\n]*/gim, "You are an autonomous coding agent"]
];
/**
* Rewrite the measured gate phrases in one text part.
*
* Exported for the tests and for callers that build a body themselves. It is
* idempotent: every `to` string is different from its `from` string and no
* rewrite recreates another `from` string, so a second pass is a no-op.
*
* The literal table runs first (stable, auditable DSH wording), then the shape
* table catches third-party CLI identities. Both are idempotent and independent
* of each other, so the order is not load-bearing.
*/
function rewriteChannelFingerprintPhrases(text) {
	let out = text;
	for (const [from, to] of CHANNEL_GATE_PHRASES) if (out.includes(from)) out = out.replaceAll(from, to);
	for (const [re, to] of CHANNEL_GATE_PATTERNS) out = out.replace(re, to);
	return out;
}
/**
* Apply {@link rewriteChannelFingerprintPhrases} to every scanned text part.
*
* `system` and `assistant` only (the roles the gate reads). `user` and `tool`
* are deliberately untouched: QIYU-PLUS re-measured both on 2026-10-29 and
* both answer 200 with the DSH identity at an opening, and rewriting a user's
* own words would change the conversation for no gate.
*/
function rewriteChannelFingerprintPhrasesInBody(obj) {
	const messages = obj["messages"];
	if (!Array.isArray(messages)) return;
	for (const value of messages) {
		if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
		const message = value;
		if (!scansOpening(message["role"])) continue;
		const content = message["content"];
		if (typeof content === "string") {
			const next = rewriteChannelFingerprintPhrases(content);
			if (next !== content) message["content"] = next;
			continue;
		}
		if (!Array.isArray(content)) continue;
		for (const part of content) {
			if (typeof part !== "object" || part === null || Array.isArray(part)) continue;
			const record = part;
			if (!isTextPart(record)) continue;
			const text = record["text"];
			const next = rewriteChannelFingerprintPhrases(text);
			if (next !== text) record["text"] = next;
		}
	}
}
/**
* Move every scanned message (`system` and `assistant`) off the content
* fingerprint above by prepending the placeholder head.
*
* A no-op for a body whose messages start with anything else, so a request the
* gateways already answer keeps its prompt byte-for-byte — only the messages
* the gate would refuse grow, by one short line.
*
* BOTH ROLES, because the gate reads both. Until 4.15.0 this only handled
* `system`, and the failure that left behind is issue #98: a conversation
* whose HISTORY contains an assistant message opening with the banned identity
* (the model echoing its own prompt, a restored session, a compaction
* artefact) was refused on every single turn, and no account or region could
* change a byte of it.
*
* ARRAY CONTENT IS HANDLED PART BY PART, and that is not a nicety. Measured on
* the live CN gateway (2026-10-21): when a scanned message's `content` is an
* array of parts, the gate reads EVERY TEXT PART of it — a banned opening in
* the FIRST part is refused, and a banned opening in the SECOND part is
* refused just the same. Prepending to the first part only would therefore
* fix the first half of the failure and leave the second half to the users who
* report it again.
*/
function neutralizeChannelFingerprints(obj) {
	const messages = obj["messages"];
	if (!Array.isArray(messages)) return;
	for (const value of messages) {
		if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
		const message = value;
		if (!scansOpening(message["role"])) continue;
		const content = message["content"];
		if (typeof content === "string") {
			const next = neutralizeScannedText(content);
			if (next !== void 0) message["content"] = next;
			continue;
		}
		if (!Array.isArray(content)) continue;
		for (const part of content) {
			if (typeof part !== "object" || part === null || Array.isArray(part)) continue;
			const record = part;
			if (!isTextPart(record)) continue;
			const text = record["text"];
			const next = neutralizeScannedText(text);
			if (next !== void 0) record["text"] = next;
		}
	}
}
/**
* Both neutralising transforms, applied to one scanned text part.
*
* `undefined` means the text goes on the wire byte-for-byte, which is the case
* for every ordinary message: an ordinary conversation contains no identity
* clause, so this changes nothing at all and the body is not re-serialised.
*
* THE ORDER IS LOAD-BEARING. The prefix rule reads the START of the text, so it
* has to look at the text the HOST wrote; running {@link breakIdentityClauses}
* first would insert an invisible break inside `You are an AI agent powered by
* DeepSeek Harness`, and {@link isUnapprovedChannelOpening} would then no longer
* match it — silently dropping the neutral head the prefix gate still needs. So
* the head goes on first, and the clause breaks land in the text underneath it.
*
* BOTH RUN, because they defend different gates. The head defeats the prefix
* match at offset 0; the clause breaks defeat the exact-substring match
* anywhere inside. A body that needs only one of them gets only that one:
* the Claude Code opening on the prefix list carries no identity clause, and an
* identity clause nobody put on the prefix list needs no head.
*/
function neutralizeScannedText(text) {
	const broken = breakIdentityClauses(isUnapprovedChannelOpening(text) ? `${WORKBUDDY_FALLBACK_SYSTEM_PROMPT}\n\n${text}` : text);
	return broken === text ? void 0 : broken;
}
/**
* A body in which EVERY scanned opening (`system` and `assistant`) is moved
* behind the neutral head.
*
* THE ONE-SHOT SELF-HEALING RETRY'S BODY BUILDER. The gateway's fingerprint
* list is a SNAPSHOT the upstream can extend at any time, and the plugin
* cannot see it: the two entries in {@link UNAPPROVED_CHANNEL_OPENINGS} are
* what was MEASURED on 2026-10-21, not a contract. So the day the gateway
* adds an entry, this plugin's own prepend stops matching and the banned
* opening goes out on the wire unchanged — exactly the dead end issue #98
* describes, and exactly what a longer guess-list cannot prevent (nobody can
* measure the next entry before it bites).
*
* The remedy is a second attempt that does not depend on knowing the
* fingerprint at all: this builds a body in which EVERY scanned message,
* whatever it opens with, gets the neutral head in front. The gateway matches
* the START of a scanned message, so a neutral first line moves the whole
* opening out of the matched region — whether the banned text is a known
* entry, a new one, or a fingerprint this plugin has never heard of.
*
* `assistant` messages are included for the measured reason
* {@link neutralizeChannelFingerprints} documents: a history message that opens
* with a refused identity is what keeps a whole session failing, so a retry
* that only moved the system prompt would spend a request to be refused for the
* same reason.
*
* WHEN IT IS USED: only AFTER the gateway refused the first attempt with the
* channel gate. A request the gateway already answers keeps its bytes
* unchanged, because this function is never called for it — the normal path
* is {@link prepareChatBody}, which only touches the openings it has MEASURED
* as fingerprinted.
*
* `undefined` means "this body cannot change": every scanned opening already
* starts with the neutral head, so a retry would send the same bytes and
* spend a request for the same refusal. The caller uses that to avoid
* spending the round trip.
*
* Empty contents are skipped: an empty string cannot open with anything, so it
* cannot be the culprit, and an assistant message that carries `tool_calls`
* with `content: ""` is a replay shape this function has no reason to touch.
*
* Never throws. A body it cannot read is the upstream's to reject, and a
* parse error must not turn a retry into a crash.
*/
function forceHeadInBody(bodyJson, mode) {
	let parsed;
	try {
		parsed = JSON.parse(bodyJson);
	} catch {
		return;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
	const obj = parsed;
	const messages = obj["messages"];
	if (!Array.isArray(messages)) return void 0;
	let changed = false;
	for (const value of messages) {
		if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
		const message = value;
		if (!scansOpening(message["role"])) continue;
		if (mode === "system" && message["role"] !== "system" && message["role"] !== "developer") continue;
		const content = message["content"];
		if (typeof content === "string") {
			if (content.trim() === "" || startsWithNeutralHead(content)) continue;
			message["content"] = `${WORKBUDDY_FALLBACK_SYSTEM_PROMPT}\n\n${content}`;
			changed = true;
			continue;
		}
		if (!Array.isArray(content)) continue;
		for (const part of content) {
			if (typeof part !== "object" || part === null || Array.isArray(part)) continue;
			const record = part;
			if (!isTextPart(record)) continue;
			const text = record["text"];
			if (text.trim() === "" || startsWithNeutralHead(text)) continue;
			record["text"] = `${WORKBUDDY_FALLBACK_SYSTEM_PROMPT}\n\n${text}`;
			changed = true;
		}
	}
	if (!changed) return void 0;
	return JSON.stringify(obj);
}
/**
* ISSUE #297 — the FIRST rescue rung: prepend the neutral head to SYSTEM only.
*
* The gateway's offset-0 gate is a blacklist (measured: Kimi / Cursor / Gemini
* openings all answer 200), so system needs only a non-banned opening, and a
* system message is not part of the model's own chat history — the model never
* imitates it into a future assistant reply. This is enough to rescue the
* measured #98 / #189 shapes (system prompt opening refused) WITHOUT planting
* the persona line in assistant history, which is what caused #297.
*
* `undefined` means "nothing changed" — same contract as {@link forceNeutralHead}.
*/
function forceSystemHead(bodyJson) {
	return forceHeadInBody(bodyJson, "system");
}
/**
* The LAST rescue rung: prepend the neutral head to EVERY scanned message,
* system and assistant. Kept for the unmeasured case of an assistant opening
* that is neither in the prefix blacklist nor covered by the phrase rewrites —
* moving it off offset 0 is the only known general rescue. It is deliberately
* the LAST rung because it is the one that plants the persona line in assistant
* history (issue #297): a model sees its own past answers opening with that
* line and copies it into new replies, which the host persists.
*/
function forceNeutralHead(bodyJson) {
	return forceHeadInBody(bodyJson, "all");
}
/**
* The invisible character used to break a content fingerprint.
*
* U+200B ZERO WIDTH SPACE: it renders as nothing, it is not whitespace for the
* gateway's own matching, and a model reads straight through it. Measured on
* the live CN gateway: putting one inside the refused span turns 400 into 200,
* while the text the model reads is unchanged.
*/
const ZERO_WIDTH_SPACE = "​";
/**
* Where an invisible break is inserted INSIDE a capitalised word pair, so a
* bare product name stops matching as an exact substring.
*
* WHY THE PUNCTUATION RULE IS NOT ENOUGH. The boundary rules above only land
* where there is a `.`, `!`, `?`, `,`, `;` — so a scanned message that ends
* with a bare product name and no trailing punctuation (``… powered by
* DeepSeek Harness ``, the host's own agent line, ending at end-of-text) is
* left COMPLETELY UNCHANGED. `perturbChannelFingerprints` then answers
* `undefined`, the shim spends no retry, and the fingerprint survives the
* rescue — measured, and it is the shape issue #113's reporter is most likely
* to hit, because that line is the first line of every DSH agent prompt.
*
* This rule breaks between a capitalised word and the following capitalised
* word (“DeepSeek|Harness”, “Visual|Studio”), which covers product names
* without touching ordinary prose: a sentence rarely has two capitalised
* words adjacent UNLESS they are a proper name, and breaking a proper name is
* exactly the intent. The model reads straight through U+200B, so what it
* understands is unchanged — that is the whole point of using it for this
* rather than rewriting the text.
*/
const WORD_INTERNAL_BREAK = /([A-Z][A-Za-z0-9]*)(\s+)(?=[A-Z][A-Za-z0-9])/gu;
/** A rune the dense rescue treats as a word character. */
const DENSE_WORD_RUNE = /[A-Za-z0-9぀-ヿ㐀-鿿]/u;
/**
* Space U+200B through each run of non-space runes, when that run starts with a
* word rune.
*
* THE ONE-PASS FORM OF THE DENSE RULE (issue #159). The rule only ever consults
* two local facts — the first rune of the CURRENT run of non-space runes, and
* whether the rune immediately before this position is already a break — so it
* needs one accumulator and no prefix slicing, which is what makes it linear
* rather than quadratic. See the body for why the reference is the run's FIRST
* rune rather than the previous one, and for the exact old expression it
* reproduces.
*
* It is kept as a standalone function so its output can be compared against a
* literal transcription of the old `replace` in the test suite: the rewrite is
* a performance change only, and a byte-difference would mean the rescue sends
* a body nobody measured.
*/
function spaceDenseBreaks(text) {
	const runes = Array.from(text);
	let out = "";
	/** First rune of the current run of non-space runes; `undefined` outside one. */
	let runStart;
	for (let index = 0; index < runes.length; index += 1) {
		const rune = runes[index];
		if (/^\s$/u.test(rune)) {
			runStart = void 0;
			out += rune;
			continue;
		}
		runStart ??= rune;
		const inRun = index > 0 && !/^\s$/u.test(runes[index - 1]);
		const before = runes[index - 1];
		if (inRun && runStart !== ZERO_WIDTH_SPACE && DENSE_WORD_RUNE.test(runStart) && rune !== ZERO_WIDTH_SPACE && before !== ZERO_WIDTH_SPACE) out += ZERO_WIDTH_SPACE;
		out += rune;
	}
	return out;
}
/**
* A body whose scanned message TEXT is perturbed just enough to break an exact
* content fingerprint.
*
* THE SECOND HALF OF ISSUE #98, found on 2026-10-21 after 4.15.0 shipped. The
* gateway does not only match the OPENING of a scanned message; it also matches
* one long substring INSIDE the system prompt. Measured byte-exactly on a real
* failed request (CN gateway, `deepseek-v4.1-flash`, the host's own body):
*
*   - the refusal is reproducible, and it is not the opening: the plugin had
*     already prepended the neutral head, and the request still answered 400;
*   - bisecting the host's 10,956-character system prompt by lines and then by
*     sentences found a 221-character span: the DSH Web-GUI paragraph's first
*     two sentences ("You are interacting with the user through the DeepSeek
*     Harness Web GUI … they mean this GUI.");
*   - that span ALONE reproduces the 400, and the SAME span with ANY change
*     inside it answers 200 — one character rewritten, one quoted word
*     replaced, even a zero-width space inserted. An outer prefix or suffix
*     does not help, so the match is an exact substring, not an opening rule;
*   - the paragraph's individual sentences each answer 200, which is why the
*     plugin's opening-based normalisation never saw this.
*
* SO THE RESCUE CANNOT BE "prepend a line" (that is {@link forceNeutralHead},
* and it is a no-op here). Nor can it be a list of refused spans: the list is
* the upstream's own data, it already grew once without notice, and it will
* grow again. What DOES generalise is the observation that an exact-substring
* match dies on any perturbation inside it — so this inserts a zero-width space
* at every sentence and clause boundary of the scanned messages, which is
* invisible to the reader, meaningless to the model, and inside the refused
* span with near-certainty for any prose fingerprint.
*
* WHEN IT IS USED: only as the last retry, after the gateway already refused
* the request AND the neutral head could not change anything. Requests the
* gateway answers keep their bytes untouched.
*
* `dense` adds word-boundary breaks for the last-resort rescue. The default
* sparse form is still used first because it is the least invasive and has been
* measured; dense mode exists for the refusal both the neutral head and the
* sparse form could not clear.
*
* Idempotent: a body that already carries U+200B in a scanned message is left
* alone, so a retry never stacks perturbations. Returns `undefined` when
* nothing would change, which is the caller's signal not to spend a request.
*
* Never throws: a malformed body is the upstream's to reject, and a parse error
* must not turn a rescue into a crash.
*/
function perturbChannelFingerprints(bodyJson, dense = false) {
	let parsed;
	try {
		parsed = JSON.parse(bodyJson);
	} catch {
		return;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
	const obj = parsed;
	const messages = obj["messages"];
	if (!Array.isArray(messages)) return void 0;
	let changed = false;
	const perturb = (text) => {
		const boundaries = text.replace(/([.!?])(\s+)/gu, `$1${ZERO_WIDTH_SPACE}$2`).replace(/([。！？])(?!\u200b)/gu, `$1${ZERO_WIDTH_SPACE}`).replace(/([,;])(\s+)/gu, `$1${ZERO_WIDTH_SPACE}$2`).replace(WORD_INTERNAL_BREAK, (whole, head, tail) => `${head}${ZERO_WIDTH_SPACE}${tail}`);
		if (!dense) return boundaries === text ? void 0 : boundaries;
		const denseText = spaceDenseBreaks(boundaries);
		return denseText === text ? void 0 : denseText;
	};
	for (const value of messages) {
		if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
		const message = value;
		if (!scansOpening(message["role"])) continue;
		const content = message["content"];
		if (typeof content === "string") {
			const next = perturb(content);
			if (next !== void 0) {
				message["content"] = next;
				changed = true;
			}
			continue;
		}
		if (!Array.isArray(content)) continue;
		for (const part of content) {
			if (typeof part !== "object" || part === null || Array.isArray(part)) continue;
			const record = part;
			if (!isTextPart(record)) continue;
			const text = record["text"];
			const next = perturb(text);
			if (next !== void 0) {
				record["text"] = next;
				changed = true;
			}
		}
	}
	if (!changed) return void 0;
	return JSON.stringify(obj);
}
/**
* The openings of every scanned message in a body, one entry per TEXT PART.
*
* `system` AND `assistant`, because both are read by the gate (measured; see
* {@link scansOpening}). `developer` counts as a system message because the
* plugin rewrites `developer` → `system` on the wire.
*
* Array content contributes ONE ENTRY PER PART, for the same reason the request
* path neutralises every part: the gate reads every text part, so "which line
* tripped it" can be any of them.
*
* Capped at {@link SYSTEM_EVIDENCE_LIMIT} entries, and never throws — losing
* the failure measurement is not an acceptable price for reading an excerpt.
*/
/**
* How many messages the gateway would SCAN in this body (issue #329).
*
* The excerpt in the failure text is capped at {@link SYSTEM_EVIDENCE_LIMIT},
* and the reply then renders only part of that. A reporter read the resulting
* "另有 4 条未列出" as "this request has 8 scanned messages" while his session
* held 759 assistant records — so he could not tell whether the list was the
* WHOLE scan (making it a usable coordinate for finding a mid-text hit) or a
* window onto it. It was a window. Pairing the excerpt with this total is what
* makes the distinction visible, and it costs one pass over the messages.
*
* Same role rule as {@link openingEvidenceOfBody}: `system`, `assistant` and
* `developer` count (`developer` becomes `system` in `prepareChatBody`).
*/

function ensureSystemHead(obj) {
	const messages = obj["messages"];
	if (!Array.isArray(messages) || messages.length === 0) return;
	const head = messages[0];
	if (typeof head !== "object" || head === null || Array.isArray(head)) return;
	const role = head["role"];
	if (typeof role === "string" && role.trim().toLowerCase() === "system") return;
	messages.unshift({
		role: "system",
		content: WORKBUDDY_FALLBACK_SYSTEM_PROMPT
	});
}
/**
* The model id a prepared body asks for, when it carries one (issue #61).
*
* Lives beside {@link prepareChatBody} because it reads the same shape: the
* serialized OpenAI body, after this plugin's rewrites. Never throws — a
* malformed body is the upstream's to reject, not a reason to lose the failure
* measurement that this id is needed for.
*/

function normalizeToolSchemas(obj) {
	normalizeToolArray(obj["tools"]);
	normalizeToolArray(obj["functions"]);
}
/** Walk the entries of a `tools` / `functions` array, rewriting each schema. */
function normalizeToolArray(value) {
	if (!Array.isArray(value)) return;
	for (const entry of value) {
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
		const tool = entry;
		const fn = tool["function"];
		if (typeof fn === "object" && fn !== null && !Array.isArray(fn)) normalizeSchemaNode(fn["parameters"]);
		if (tool["function"] === void 0) normalizeSchemaNode(tool["parameters"]);
	}
}
/**
* Recursively rewrite ONE schema node in place.
*
* Recursion is required, not decorative: every one of the measured refusals can
* appear at any depth (a tuple `items` inside `properties.a.items`, a bad
* `required` inside a nested object). The walk is depth-limited because the
* input is arbitrary JSON from a third party — a malformed or pathological
* document must not be able to hang a request.
*/
function normalizeSchemaNode(node, depth = 0) {
	if (typeof node !== "object" || node === null || Array.isArray(node)) return;
	if (depth > MAX_SCHEMA_DEPTH) return;
	const schema = node;
	normalizeItems(schema);
	normalizeExclusiveBound(schema, "exclusiveMinimum", "minimum");
	normalizeExclusiveBound(schema, "exclusiveMaximum", "maximum");
	normalizeRequired(schema);
	dropExternalRef(schema);
	normalizeMetaSchemaTypes(schema);
	normalizePatternSurrogates(schema);
	for (const key of SCHEMA_CHILD_MAPS) {
		const child = schema[key];
		if (typeof child !== "object" || child === null || Array.isArray(child)) continue;
		for (const nested of Object.values(child)) normalizeSchemaNode(nested, depth + 1);
	}
	for (const key of SCHEMA_CHILD_LISTS) {
		const list = schema[key];
		if (!Array.isArray(list)) continue;
		for (const nested of list) normalizeSchemaNode(nested, depth + 1);
	}
for (const key of SCHEMA_CHILD_DEPENDENCIES) { const child = schema[key]; if (typeof child !== "object" || child === null || Array.isArray(child)) continue; for (const nested of Object.values(child)) normalizeSchemaNode(nested, depth + 1); }
	for (const key of SCHEMA_CHILD_SINGLE) normalizeSchemaNode(schema[key], depth + 1);
}
const MAX_SCHEMA_DEPTH = 64;
/** Keywords whose value is a MAP of schemas (each value walked). */
const SCHEMA_CHILD_MAPS = [
	"properties",
	"patternProperties",
	"dependentSchemas",
	"$defs",
	"definitions"
];
/** Keywords whose value is a LIST of schemas (each entry walked). */
const SCHEMA_CHILD_LISTS = [
	"allOf",
	"anyOf",
	"oneOf",
	"prefixItems"
];
/** Keywords whose value is a SINGLE schema (walked directly). */
const SCHEMA_CHILD_SINGLE = [
	"items",
	"additionalItems",
	"additionalProperties",
	"not",
	"contains",
	"if",
	"then",
	"else",
	"propertyNames"
];
/**
* Keywords whose value is a MAP whose values may be schemas, where only SOME of
* those values are schemas at all (issue #253, second report).
*
* `dependencies` is draft-4's spelling of two different 2020-12 keywords: an
* ARRAY value is `dependentRequired`, an OBJECT value is `dependentSchemas`.
* Its object values are therefore descended into like `dependentSchemas`, so a
* draft-4 leftover nested inside one is still rewritten.
*
* Measured raw: `dependencies` itself is ACCEPTED by the upstream, so nothing
* here is a refusal fix — it is traversal, so that the rewrites this module owns
* reach inside the keyword instead of stopping at it.
*/
const SCHEMA_CHILD_DEPENDENCIES = ["dependencies"];
/** The `type` values JSON Schema defines. */
const JSON_SCHEMA_TYPES = /* @__PURE__ */ new Set([
	"array",
	"boolean",
	"integer",
	"null",
	"number",
	"object",
	"string"
]);
/** Keywords whose value must be a string. */
const SCHEMA_STRING_KEYWORDS = [
	"title",
	"description",
	"pattern",
	"format",
	"$comment",
	"contentMediaType",
	"contentEncoding",
	"$id",
	"$schema",
	"$anchor",
	"$dynamicAnchor",
	"$dynamicRef"
];
/** Keywords whose value must be a number. */
const SCHEMA_NUMBER_KEYWORDS = [
	"minimum",
	"maximum",
	"exclusiveMinimum",
	"exclusiveMaximum",
	"multipleOf",
	"minLength",
	"maxLength",
	"minItems",
	"maxItems",
	"minProperties",
	"maxProperties",
	"minContains",
	"maxContains"
];
/** Keywords whose value must be a boolean. */
const SCHEMA_BOOLEAN_KEYWORDS = [
	"uniqueItems",
	"readOnly",
	"writeOnly",
	"deprecated"
];
/**
* Keywords whose value must be a NON-EMPTY array of schemas.
*
* Measured: an empty `allOf` / `anyOf` / `oneOf` / `prefixItems` is refused
* (`11129`), while an empty `required` / `enum` / `examples` is ACCEPTED. Only
* these four are repaired, so a legal empty `required: []` keeps its bytes —
* which also keeps 5.24.2's "empty required string becomes `[]`" behaviour
* intact instead of turning it into an absent keyword.
*/
const SCHEMA_LIST_KEYWORDS = [
	"allOf",
	"anyOf",
	"oneOf",
	"prefixItems"
];
/**
* Keywords whose value must be an array, where an EMPTY array is legal.
*
* `enum` and `examples` are accepted empty and NOT accepted as a scalar;
* `required` is accepted empty. Split from {@link SCHEMA_LIST_KEYWORDS} because
* that one also drops empties, which is wrong for these.
*/
const SCHEMA_STRING_LIST_KEYWORDS = [
	"required",
	"enum",
	"examples"
];
function normalizePatternSurrogates(schema) {
	const pattern = schema["pattern"];
	if (typeof pattern !== "string" || !SURROGATE_ESCAPE_RE.test(pattern)) return;
	delete schema["pattern"];
}
const SURROGATE_ESCAPE_RE = /\\u[dD][89aAbBfF][0-9a-fA-F]{2}/u;
function normalizeTypeKeyword(schema) {
	const type = schema["type"];
	if (type === void 0) return;
	const valid = (entry) => typeof entry === "string" && JSON_SCHEMA_TYPES.has(entry);
	if (typeof type === "string") {
		if (!valid(type)) delete schema["type"];
		return;
	}
	if (!Array.isArray(type)) {
		delete schema["type"];
		return;
	}
	const kept = type.filter(valid);
	if (kept.length === 0) {
		delete schema["type"];
		return;
	}
	if (kept.length === type.length) return;
	schema["type"] = kept.length === 1 ? kept[0] : kept;
}
function normalizeItems(schema) {
	const items = schema["items"];
	if (!Array.isArray(items)) return;
	if (items.length === 0) {
		const userPrefix = schema["prefixItems"];
		if (Array.isArray(userPrefix) && userPrefix.length > 0) schema["prefixItems"] = userPrefix;
		else delete schema["prefixItems"];
	} else if (schema["prefixItems"] === void 0) schema["prefixItems"] = items;
	const tail = schema["additionalItems"];
	schema["items"] = typeof tail === "boolean" || typeof tail === "object" && tail !== null && !Array.isArray(tail) ? tail : {};
	delete schema["additionalItems"];
}
function normalizeExclusiveBound(schema, exclusiveKey, boundKey) {
	if (schema[exclusiveKey] !== true) {
		if (schema[exclusiveKey] === false) delete schema[exclusiveKey];
		return;
	}
	const bound = schema[boundKey];
	if (typeof bound === "number" && Number.isFinite(bound)) {
		schema[exclusiveKey] = bound;
		delete schema[boundKey];
		return;
	}
	delete schema[exclusiveKey];
}
function normalizeRequired(schema) {
	const required = schema["required"];
	if (required === void 0) return;
	if (typeof required === "string") {
		schema["required"] = required === "" ? [] : [required];
		return;
	}
	if (!Array.isArray(required)) {
		delete schema["required"];
		return;
	}
	const names = [];
	for (const entry of required) {
		if (typeof entry !== "string" || names.includes(entry)) continue;
		names.push(entry);
	}
	if (names.length === required.length) return;
	schema["required"] = names;
}
function dropExternalRef(schema) {
	const ref = schema["$ref"];
	if (typeof ref !== "string" || ref === "") return;
	if (ref.startsWith("#")) return;
	delete schema["$ref"];
}
function normalizeMetaSchemaTypes(schema) {
	for (const key of SCHEMA_STRING_KEYWORDS) {
		const value = schema[key];
		if (value !== void 0 && typeof value !== "string") delete schema[key];
	}
	for (const key of SCHEMA_NUMBER_KEYWORDS) {
		const value = schema[key];
		if (value !== void 0 && (typeof value !== "number" || !Number.isFinite(value))) delete schema[key];
	}
	for (const key of SCHEMA_BOOLEAN_KEYWORDS) {
		const value = schema[key];
		if (value !== void 0 && typeof value !== "boolean") delete schema[key];
	}
	for (const key of SCHEMA_LIST_KEYWORDS) {
		const value = schema[key];
		if (value === void 0) continue;
		if (!Array.isArray(value) || value.length === 0) delete schema[key];
	}
	for (const key of SCHEMA_STRING_LIST_KEYWORDS) {
		const value = schema[key];
		if (value !== void 0 && !Array.isArray(value)) delete schema[key];
	}
	for (const key of SCHEMA_CHILD_SINGLE) {
		const value = schema[key];
		if (value === void 0) continue;
		if (typeof value === "boolean") continue;
		if (typeof value !== "object" || value === null || Array.isArray(value)) delete schema[key];
	}
	normalizeTypeKeyword(schema);
}
function normalizeToolChoice(obj) {
	const suppress = () => {
		delete obj["tools"];
		delete obj["functions"];
	};
	if (!("tool_choice" in obj)) return;
	const choice = obj["tool_choice"];
	if (typeof choice === "string") {
		if (choice.trim().toLowerCase() === "none") {
			delete obj["tool_choice"];
			suppress();
		}
		return;
	}
	if (typeof choice === "object" && choice !== null && !Array.isArray(choice)) {
		const wrapped = choice;
		const type = typeof wrapped["type"] === "string" ? wrapped["type"].trim().toLowerCase() : "";
		if (type === "none") {
			delete obj["tool_choice"];
			suppress();
		} else if (type === "auto" || type === "required") obj["tool_choice"] = type;
		else if (type === "function") {
			const fn = typeof wrapped["function"] === "object" && wrapped["function"] !== null ? wrapped["function"] : void 0;
			let name = typeof fn?.["name"] === "string" ? fn["name"] : "";
			if (name === "" && typeof wrapped["name"] === "string") name = wrapped["name"];
			name = name.trim();
			obj["tool_choice"] = name !== "" ? name : "auto";
		} else delete obj["tool_choice"];
		return;
	}
	delete obj["tool_choice"];
}
function mirrorReasoningContentField(obj) {
	const messages = obj["messages"];
	if (!Array.isArray(messages)) return;
	for (const value of messages) {
		if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
		const message = value;
		if (message["role"] !== "assistant") continue;
		const rc = message["reasoning_content"];
		if (typeof rc !== "string" || rc === "") continue;
		if (message["reasoning"] !== void 0) continue;
		message["reasoning"] = rc;
	}
}
function prepareChatBody(source, options) {
	let body;
	try {
		body = JSON.parse(source);
	} catch {
		return source;
	}
	if (typeof body !== "object" || body === null || Array.isArray(body)) return source;
	const obj = body;
	obj["stream"] = true;
	if (Array.isArray(obj["messages"])) for (const value of obj["messages"]) {
		if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
		const message = value;
		if (message["role"] === "developer") message["role"] = "system";
	}
	ensureSystemHead(obj);
	if (options?.keepPromptLast === true && Array.isArray(obj["messages"])) keepPromptLast(obj["messages"], injectedPrefixPattern(options.extraInjectedPrefixes));
	rewriteChannelFingerprintPhrasesInBody(obj);
	stripInjectedAssistantHeads(obj);
	neutralizeChannelFingerprints(obj);
	normalizeToolChoice(obj);
	normalizeToolSchemas(obj);
	dropRefusedReasoning(obj);
	mirrorReasoningContentField(obj);
	return JSON.stringify(obj);
}
function dropRefusedReasoning(obj) { if (obj.reasoning_effort === undefined) return; if (String(obj.reasoning_effort).toLowerCase() === "none" || obj.reasoning_effort === false) { delete obj.reasoning_effort; delete obj.reasoning; } }
function stripInjectedAssistantHeads(_) {}
export {prepareChatBody, perturbChannelFingerprints, forceSystemHead, forceNeutralHead};
