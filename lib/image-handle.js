// Native-handle verification for workspace images on Windows and macOS.
// `koffi` is optional and loaded lazily only on win32/darwin; Linux never loads it.
// Missing binding or any native construction failure yields null so callers fail
// closed (501) and never fall back to a path-only read.
import { createRequire } from "node:module";
import * as nodeFs from "node:fs";

const require = createRequire(import.meta.url);

const WINDOWS_KERNEL32 = "kernel32.dll";
const MACOS_LIBSYSTEM = "/usr/lib/libSystem.B.dylib";
const MACOS_F_GETPATH = 50;

function windowsForbidden() {
	return Object.assign(new Error("unverified-image"), { code: "EACCES" });
}

// Local drives only: reject UNC, device names, streams/ADS, DOS aliases, and
// segments ending in a dot/space before any handle is created.
function assertWindowsPath(name) {
	if (typeof name !== "string"
		|| !/^[A-Za-z]:\\/.test(name)
		|| /[:\0]/.test(name.slice(2))
		|| name.split("\\").some((part) => /[ .]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
		throw windowsForbidden();
	}
}

export function createWindowsImageHandles(koffiLike) {
	const dll = koffiLike.load(WINDOWS_KERNEL32);
	const bind = (name, result, args) => dll.func("__stdcall", name, result, args);
	const open = bind("CreateFileW", "intptr_t", ["str16", "uint32", "uint32", "void *", "uint32", "uint32", "intptr_t"]);
	const close = bind("CloseHandle", "int", ["intptr_t"]);
	const kind = bind("GetFileType", "uint32", ["intptr_t"]);
	const info = bind("GetFileInformationByHandle", "int", ["intptr_t", "void *"]);
	const path = bind("GetFinalPathNameByHandleW", "uint32", ["intptr_t", "void *", "uint32", "uint32"]);
	const read = bind("ReadFile", "int", ["intptr_t", "void *", "uint32", "void *", "void *"]);
	return {
		openSync(name) {
			assertWindowsPath(name);
			// GENERIC_READ, SHARE_READ, OPEN_EXISTING, OPEN_REPARSE_POINT
			const h = open("\\\\?\\" + name, 0x80000000, 1, null, 3, 0x00200000, 0);
			if (h == -1) throw new Error("image-not-found");
			try {
				const meta = Buffer.alloc(52); // BY_HANDLE_FILE_INFORMATION
				if (kind(h) !== 1 || !info(h, meta) || (meta.readUInt32LE(0) & 0x410)) {
					throw windowsForbidden();
				}
				return { h, size: meta.readUInt32LE(32) * 0x100000000 + meta.readUInt32LE(36) };
			} catch (err) {
				close(h);
				throw err;
			}
		},
		fstatSync: (file) => ({ size: file.size, isFile: () => true }),
		pathOf({ h }) {
			const buf = Buffer.alloc(65536);
			const n = path(h, buf, buf.length / 2, 0);
			if (!n || n >= buf.length / 2) throw windowsForbidden();
			const full = buf.toString("utf16le", 0, n * 2);
			if (!/^\\\\\?\\[a-z]:\\/i.test(full) || full.slice(6).includes(":")) throw windowsForbidden();
			return full.slice(4);
		},
		readSync({ h }, buf, offset, size) {
			const count = Buffer.alloc(4);
			if (!read(h, buf.subarray(offset), size, count, null)) throw new Error("read-failed");
			return count.readUInt32LE();
		},
		closeSync: ({ h }) => close(h),
	};
}

export function createMacImageHandles(koffiLike, fsImpl = nodeFs) {
	const constants = fsImpl?.constants ?? {};
	if (constants.O_NOFOLLOW == null) return null;
	const fcntl = koffiLike.load(MACOS_LIBSYSTEM).func("int fcntl(int fd, int cmd, ...)");
	return {
		openSync: (name) => fsImpl.openSync(
			name,
			(constants.O_RDONLY ?? 0) | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0),
		),
		fstatSync: (...args) => fsImpl.fstatSync(...args),
		readSync: (...args) => fsImpl.readSync(...args),
		closeSync: (...args) => fsImpl.closeSync(...args),
		pathOf(fd) {
			const out = Buffer.alloc(1024);
			if (fcntl(fd, MACOS_F_GETPATH, "void *", out) !== 0 || out.indexOf(0) < 1) {
				throw new Error("unverified-image");
			}
			const end = out.indexOf(0);
			// fatal UTF-8 decoding: malformed native paths fail closed (verifier -> 501).
			return new TextDecoder("utf-8", { fatal: true }).decode(out.subarray(0, end));
		},
	};
}

export function buildNativeImageHandles(platform, loadKoffi, options = {}) {
	try {
		if (platform === "win32") return createWindowsImageHandles(loadKoffi());
		if (platform === "darwin") return createMacImageHandles(loadKoffi(), options.fs ?? nodeFs);
	} catch {
		// Optional binding unavailable or native binding construction failed.
	}
	return null;
}

let native;
export function nativeImageHandles() {
	if (native !== undefined) return native;
	native = null;
	try {
		native = buildNativeImageHandles(process.platform, () => require("koffi"));
	} catch {
		native = null;
	}
	return native;
}
