import { resolve } from "node:path";
import { asPlainObject, rejectUnknownKeys, resolveInputPath } from "../shared/input.ts";
import { OUTPUT_CAP } from "../shared/bounded-spawn.ts";

export const DEFAULT_TIMEOUT_SEC = 60;
export const MAX_TIMEOUT_SEC = 600;
export const FILTERED_CAPTURE_CAP = 512 * 1024;

const ALLOWED_KEYS = ["command", "args", "cwd", "unsetEnv", "headLines", "tailLines", "grep", "timeout"] as const;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const SHELL_BINARIES = new Set([
	"bash",
	"sh",
	"zsh",
	"dash",
	"fish",
	"ksh",
	"csh",
	"tcsh",
	"pwsh",
	"powershell",
	"cmd",
	"busybox",
]);

const WRAPPER_BINARIES = new Set(["env", "eval", "exec", "xargs", "nohup"]);
const NODE_LIKE_BINARIES = new Set(["node", "bun", "deno"]);
const PYTHON_LIKE_BINARIES = new Set(["python", "python3", "py"]);
const VERSIONED_PYTHON_RE = /^python\d+(\.\d+)*$/;
const RUBY_BINARY = "ruby";
const PERL_BINARY = "perl";
const LEADING_SHORT_FLAGS_RE = /^-([A-Za-z]+)/;

const NODE_VALUE_FLAGS = new Set([
	"-r",
	"--require",
	"--import",
	"--loader",
	"--experimental-loader",
	"-C",
	"--conditions",
	"--input-type",
	"--env-file",
	"--env-file-if-exists",
	"--watch-path",
	"--diagnostic-dir",
	"--redirect-warnings",
	"--title",
	"--heapsnapshot-near-heap-limit",
	"--max-old-space-size",
	"--cpu-prof-dir",
	"--heap-prof-dir",
	"--test-name-pattern",
	"--test-reporter",
	"--test-reporter-destination",
	"--preload",
	"--cwd",
	"-c",
	"--config",
]);

const DENO_VALUE_FLAGS = new Set([
	"-L",
	"--log-level",
	"-c",
	"--config",
	"--import-map",
	"--lock",
	"--cert",
	"--location",
	"--seed",
	"--v8-flags",
	"--ext",
	"--env-file",
]);

const RUBY_VALUE_FLAGS = new Set(["-I", "-r", "-E", "--encoding", "-F", "-C"]);
const PERL_VALUE_FLAGS = new Set(["-I"]);
const PHP_VALUE_FLAGS = new Set(["-c", "-d", "-f", "-z"]);

export interface NormalizedExecInput {
	command: string;
	args: string[];
	cwd: string;
	unsetEnv: string[];
	headLines?: number;
	tailLines?: number;
	grep?: string;
	timeoutMs: number;
}

/** Normalize an executable path/name to its bare lowercase basename without Windows script/exe suffixes. */
export function normalizeExecutableName(command: string): string {
	const normalized = command.replace(/\\/g, "/");
	const lastSlash = normalized.lastIndexOf("/");
	const base = (lastSlash === -1 ? normalized : normalized.slice(lastSlash + 1)).toLowerCase();
	return base.replace(/\.(exe|cmd|bat)$/, "");
}

function hasLeadingShortFlag(arg: string, letters: string): boolean {
	const match = LEADING_SHORT_FLAGS_RE.exec(arg);
	if (!match) return false;
	const flags = match[1]!;
	for (const letter of letters) {
		if (flags.includes(letter)) return true;
	}
	return false;
}

/**
 * Reject shells, multi-call binaries, command wrappers, and interpreter inline-eval flags.
 * Throws an Error with guidance when a rejected pattern is found.
 */
export function checkEscapeHatch(command: string, args: readonly string[]): void {
	const name = normalizeExecutableName(command);
	if (SHELL_BINARIES.has(name)) {
		throw new Error(`exec: shell or multi-call binary '${name}' is not allowed; use the bash tool instead`);
	}
	if (WRAPPER_BINARIES.has(name)) {
		throw new Error(`exec: wrapper '${name}' is not allowed; use the bash tool instead`);
	}

	const dashDashIdx = args.indexOf("--");
	const preDash = dashDashIdx === -1 ? args : args.slice(0, dashDashIdx);

	if (NODE_LIKE_BINARIES.has(name)) {
		const valueFlags = name === "deno" ? DENO_VALUE_FLAGS : NODE_VALUE_FLAGS;
		let skipNext = false;
		for (const arg of preDash) {
			if (skipNext) {
				skipNext = false;
				continue;
			}
			if (arg === "-") break;
			if (!arg.startsWith("-")) {
				if (name === "deno" && arg === "eval") {
					throw new Error("exec: 'deno eval' is not allowed; use the bash tool instead");
				}
				break;
			}
			if (
				arg === "-e" ||
				arg === "-p" ||
				arg === "--eval" ||
				arg === "--print" ||
				arg.startsWith("--eval=") ||
				arg.startsWith("--print=") ||
				hasLeadingShortFlag(arg, "ep")
			) {
				throw new Error(`exec: inline evaluation flag '${arg}' for '${name}' is not allowed; use the bash tool instead`);
			}
			if (valueFlags.has(arg)) {
				skipNext = true;
			}
		}
		return;
	}

	if (PYTHON_LIKE_BINARIES.has(name) || VERSIONED_PYTHON_RE.test(name)) {
		let skipNext = false;
		for (const arg of preDash) {
			if (skipNext) {
				skipNext = false;
				continue;
			}
			if (arg === "-") break;
			if (!arg.startsWith("-")) break;
			if (arg === "-W" || arg === "-X" || arg === "--check-hash-based-pycs") {
				skipNext = true;
				continue;
			}
			if (arg.startsWith("-W") || arg.startsWith("-X")) continue;
			if (arg === "-c" || arg.startsWith("-c") || hasLeadingShortFlag(arg, "c")) {
				throw new Error(`exec: inline evaluation flag '${arg}' for '${name}' is not allowed; use the bash tool instead`);
			}
			if (arg === "-m" || arg.startsWith("-m") || hasLeadingShortFlag(arg, "m")) {
				break;
			}
		}
		return;
	}

	if (name === RUBY_BINARY) {
		let skipNext = false;
		for (const arg of preDash) {
			if (skipNext) {
				skipNext = false;
				continue;
			}
			if (arg === "-") break;
			if (!arg.startsWith("-")) break;
			if (
				arg === "-e" ||
				arg.startsWith("-e") ||
				arg === "--eval" ||
				arg.startsWith("--eval=") ||
				hasLeadingShortFlag(arg, "e")
			) {
				throw new Error(`exec: inline evaluation flag '${arg}' for '${name}' is not allowed; use the bash tool instead`);
			}
			if (RUBY_VALUE_FLAGS.has(arg)) {
				skipNext = true;
			}
		}
		return;
	}

	if (name === PERL_BINARY) {
		let skipNext = false;
		for (const arg of preDash) {
			if (skipNext) {
				skipNext = false;
				continue;
			}
			if (arg === "-") break;
			if (!arg.startsWith("-")) break;
			if (
				arg === "-e" ||
				arg.startsWith("-e") ||
				arg === "-E" ||
				arg.startsWith("-E") ||
				arg === "--eval" ||
				arg.startsWith("--eval=") ||
				hasLeadingShortFlag(arg, "eE")
			) {
				throw new Error(`exec: inline evaluation flag '${arg}' for '${name}' is not allowed; use the bash tool instead`);
			}
			if (PERL_VALUE_FLAGS.has(arg)) {
				skipNext = true;
			}
		}
		return;
	}

	if (name === "php") {
		let skipNext = false;
		for (const arg of preDash) {
			if (skipNext) {
				skipNext = false;
				continue;
			}
			if (arg === "-") break;
			if (!arg.startsWith("-")) break;
			if (
				arg === "-r" ||
				arg.startsWith("-r") ||
				arg === "--run" ||
				arg.startsWith("--run=") ||
				hasLeadingShortFlag(arg, "r")
			) {
				throw new Error(`exec: inline evaluation flag '${arg}' for '${name}' is not allowed; use the bash tool instead`);
			}
			if (PHP_VALUE_FLAGS.has(arg)) {
				skipNext = true;
			}
		}
	}
}

function optionalPositiveInt(obj: Record<string, unknown>, key: string): number | undefined {
	const value = obj[key];
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
		throw new Error(`exec: '${key}' must be a positive integer`);
	}
	return value;
}

/** Validate and normalize raw `exec` tool parameters. */
export function normalizeExecInput(input: unknown, sessionCwd: string): NormalizedExecInput {
	const obj = asPlainObject(input, "exec");
	rejectUnknownKeys(obj, ALLOWED_KEYS, "exec");

	if (typeof obj.command !== "string" || !obj.command.trim()) {
		throw new Error("exec: 'command' must be a non-empty string");
	}
	if (obj.command.includes("\0")) {
		throw new Error("exec: 'command' must not contain NUL bytes");
	}
	const command = obj.command.trim();

	let args: string[] = [];
	if (obj.args !== undefined) {
		if (!Array.isArray(obj.args) || obj.args.some((a) => typeof a !== "string")) {
			throw new Error("exec: 'args' must be an array of strings");
		}
		for (const arg of obj.args) {
			if (arg.includes("\0")) {
				throw new Error("exec: 'args' entries must not contain NUL bytes");
			}
		}
		args = [...obj.args];
	}

	const cwd = obj.cwd === undefined ? resolve(sessionCwd) : resolveInputPath(obj.cwd, sessionCwd, "exec: 'cwd'");

	let unsetEnv: string[] = [];
	if (obj.unsetEnv !== undefined) {
		if (!Array.isArray(obj.unsetEnv) || obj.unsetEnv.some((v) => typeof v !== "string")) {
			throw new Error("exec: 'unsetEnv' must be an array of strings");
		}
		for (const name of obj.unsetEnv) {
			if (!ENV_NAME_RE.test(name)) {
				throw new Error(`exec: invalid environment variable name '${name}' in 'unsetEnv'`);
			}
		}
		unsetEnv = [...obj.unsetEnv];
	}

	const headLines = optionalPositiveInt(obj, "headLines");
	const tailLines = optionalPositiveInt(obj, "tailLines");

	let grep: string | undefined;
	if (obj.grep !== undefined) {
		if (typeof obj.grep !== "string" || obj.grep.length === 0) {
			throw new Error("exec: 'grep' must be a non-empty string");
		}
		try {
			new RegExp(obj.grep);
		} catch (err) {
			throw new Error(`exec: invalid 'grep' regex: ${err instanceof Error ? err.message : String(err)}`);
		}
		grep = obj.grep;
	}

	let timeoutSec = DEFAULT_TIMEOUT_SEC;
	if (obj.timeout !== undefined) {
		if (typeof obj.timeout !== "number" || !Number.isFinite(obj.timeout) || obj.timeout < 1 || obj.timeout > MAX_TIMEOUT_SEC) {
			throw new Error(`exec: 'timeout' must be a finite number between 1 and ${MAX_TIMEOUT_SEC} seconds`);
		}
		timeoutSec = obj.timeout;
	}
	const timeoutMs = Math.round(timeoutSec * 1000);

	checkEscapeHatch(command, args);

	return {
		command,
		args,
		cwd,
		unsetEnv,
		...(headLines !== undefined ? { headLines } : {}),
		...(tailLines !== undefined ? { tailLines } : {}),
		...(grep !== undefined ? { grep } : {}),
		timeoutMs,
	};
}

export function formatExecSubject(command: string, args: readonly string[]): string {
	return args.length > 0 ? `${command} ${args.join(" ")}` : command;
}

function truncateUtf8Safe(text: string, maxBytes: number): { text: string; truncated: boolean } {
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return { text, truncated: false };
	if (maxBytes <= 0) return { text: "", truncated: true };
	let end = maxBytes;
	// If the byte at `maxBytes` is a UTF-8 continuation byte (10xxxxxx),
	// walk back to the leading byte so we never split a multibyte character.
	if (end < buf.length && (buf[end]! & 0xc0) === 0x80) {
		while (end > 0 && (buf[end - 1]! & 0xc0) === 0x80) {
			end--;
		}
		if (end > 0) end--;
	}
	return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

/** Apply grep, headLines, tailLines, and UTF-8 safe byte-cap truncation to exec output. */
export function filterExecOutput(
	text: string,
	options: { grep?: string; headLines?: number; tailLines?: number; maxBytes?: number } = {},
): { text: string; truncated: boolean } {
	let lines: string[] | null = null;
	const splitLines = (): string[] => {
		const normalized = text.replace(/\r?\n$/, "");
		return normalized.length === 0 ? [] : normalized.split(/\r?\n/);
	};

	if (options.grep !== undefined) {
		const re = new RegExp(options.grep);
		lines = splitLines().filter((line) => re.test(line));
	}

	if (options.headLines !== undefined) {
		lines ??= splitLines();
		lines = lines.slice(0, options.headLines);
	}

	if (options.tailLines !== undefined) {
		lines ??= splitLines();
		lines = lines.slice(-options.tailLines);
	}

	const joined = lines === null ? text : lines.join("\n");
	return truncateUtf8Safe(joined, options.maxBytes ?? OUTPUT_CAP);
}
