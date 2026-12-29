// #278 C：Windows/macOS 原生图片句柄适配器的 Linux 可测注入用例。
// 不安装、不 require 真实 koffi；全部通过 fake koffi / fake fs 覆盖绑定语义。
import test from "node:test";
import assert from "node:assert/strict";
import {
	buildNativeImageHandles,
	createMacImageHandles,
	createWindowsImageHandles,
	nativeImageHandles,
} from "../lib/image-handle.js";

function fakeWindowsKoffi(overrides = {}) {
	const calls = { load: [], funcs: [], create: [], close: [], kind: [], info: [], path: [], read: [] };
	const state = {
		handleResult: 42,
		fileType: 1,
		infoOk: true,
		attributes: 0x80,
		sizeLow: 4,
		sizeHigh: 0,
		finalPath: "\\\\?\\C:\\ws\\pic.png",
		pathCount: undefined,
		readOk: true,
		readBytes: Buffer.from("abcd"),
		...overrides,
	};
	const impl = {
		CreateFileW(...args) { calls.create.push(args); return state.handleResult; },
		CloseHandle(handle) { calls.close.push(handle); return 1; },
		GetFileType(handle) { calls.kind.push(handle); return state.fileType; },
		GetFileInformationByHandle(handle, meta) {
			calls.info.push([handle, meta]);
			if (!state.infoOk) return 0;
			meta.writeUInt32LE(state.attributes, 0);
			// BY_HANDLE_FILE_INFORMATION：nFileSizeHigh 在 offset 32，nFileSizeLow 在 offset 36。
			meta.writeUInt32LE(state.sizeHigh, 32);
			meta.writeUInt32LE(state.sizeLow, 36);
			return 1;
		},
		GetFinalPathNameByHandleW(handle, buf, chars, flags) {
			calls.path.push([handle, buf.length, chars, flags]);
			if (state.pathCount !== undefined) return state.pathCount;
			if (state.finalPath === null) return 0;
			buf.write(state.finalPath, 0, "utf16le");
			return state.finalPath.length;
		},
		ReadFile(handle, buf, length, countBuf, overlapped) {
			calls.read.push([handle, buf, length, overlapped]);
			if (!state.readOk) return 0;
			const take = Math.min(length, state.readBytes.length);
			state.readBytes.copy(buf, 0, 0, take);
			countBuf.writeUInt32LE(take, 0);
			return 1;
		},
	};
	const dll = {
		func(convention, name, result, args) {
			calls.funcs.push([convention, name, result, args]);
			return impl[name];
		},
	};
	return {
		koffi: { load(name) { calls.load.push(name); return dll; } },
		calls,
		state,
	};
}

function fakeMacKoffi({ result = 0, path = "/ws/project/pic.png", raw = null, throws = false } = {}) {
	const calls = { load: [], fcntl: [], signature: null };
	const dll = {
		func(signature) {
			calls.signature = signature;
			return (fd, cmd, type, out) => {
				calls.fcntl.push([fd, cmd, type, out?.length]);
				if (throws) throw new Error("fcntl-boom");
				if (result !== 0) return result;
				if (raw !== null) raw.copy(out, 0);
				else out.write(path, 0, "utf8");
				return 0;
			};
		},
	};
	return {
		koffi: { load(name) { calls.load.push(name); return dll; } },
		calls,
	};
}

function fakeMacFs({ hasNoFollow = true, opened = [], closed = [], statSize = 4, openError = null } = {}) {
	const constants = { O_RDONLY: 0, O_NONBLOCK: 8 };
	if (hasNoFollow) constants.O_NOFOLLOW = 4;
	return {
		constants,
		opened,
		closed,
		openSync(name, flags) {
			opened.push([name, flags]);
			if (openError) throw openError;
			return 9;
		},
		fstatSync: () => ({ size: statSize, isFile: () => true }),
		readSync: () => 0,
		closeSync(fd) { closed.push(fd); },
	};
}

test("Windows 句柄：本地盘路径校验矩阵在创建句柄前拒绝（零 CreateFileW）", () => {
	const fake = fakeWindowsKoffi();
	const handles = createWindowsImageHandles(fake.koffi);
	const rejected = [
		"pic.png",
		"..\\pic.png",
		"C:pic.png",
		"\\\\server\\share\\pic.png",
		"\\\\?\\C:\\ws\\pic.png",
		"\\\\.\\C:\\ws\\pic.png",
		"C:\\ws\\pic.png:ads",
		"C:\\ws\\pic.png:",
		"C:\\ws\\CON",
		"C:\\ws\\NUL.png",
		"C:\\ws\\COM1",
		"C:\\ws\\LPT9.txt",
		"C:\\ws\\pic.",
		"C:\\ws\\pic ",
		"C:\\ws\\a\0b.png",
	];
	for (const path of rejected) {
		assert.throws(
			() => handles.openSync(path),
			(err) => err?.code === "EACCES",
			`应拒绝 ${JSON.stringify(path)}`,
		);
	}
	assert.deepEqual(fake.calls.create, [], "拒绝路径不得先创建句柄");
});

test("Windows 句柄：CreateFileW flags/\\\\?\\ 前缀、属性过滤、大小 high/low 与 CloseHandle", () => {
	const fake = fakeWindowsKoffi({ sizeLow: 0x12345678, sizeHigh: 1 });
	const handles = createWindowsImageHandles(fake.koffi);
	const opened = handles.openSync("C:\\ws\\pic.png");
	assert.deepEqual(fake.calls.load, ["kernel32.dll"]);
	assert.equal(fake.calls.create.length, 1);
	const args = fake.calls.create[0];
	assert.equal(args[0], "\\\\?\\C:\\ws\\pic.png");
	assert.equal(args[1], 0x80000000, "GENERIC_READ");
	assert.equal(args[2], 1, "FILE_SHARE_READ");
	assert.equal(args[3], null);
	assert.equal(args[4], 3, "OPEN_EXISTING");
	assert.equal(args[5], 0x00200000, "FILE_FLAG_OPEN_REPARSE_POINT");
	assert.equal(args[6], 0);
	assert.equal(opened.h, 42);
	assert.equal(opened.size, 0x100000000 + 0x12345678);
	assert.equal(handles.fstatSync(opened).size, opened.size);
	assert.equal(handles.fstatSync(opened).isFile(), true);
	handles.closeSync(opened);
	assert.deepEqual(fake.calls.close, [42]);
});

test("Windows 句柄：非磁盘/属性 0x410/信息失败均 EACCES 且关闭已开句柄", () => {
	for (const overrides of [
		{ fileType: 2 },
		{ fileType: 0 },
		{ attributes: 0x10 },
		{ attributes: 0x400 },
		{ attributes: 0x410 },
		{ infoOk: false },
	]) {
		const fake = fakeWindowsKoffi(overrides);
		const handles = createWindowsImageHandles(fake.koffi);
		assert.throws(
			() => handles.openSync("C:\\ws\\pic.png"),
			(err) => err?.code === "EACCES",
			JSON.stringify(overrides),
		);
		assert.deepEqual(fake.calls.close, [42], `失败必须关闭句柄：${JSON.stringify(overrides)}`);
	}
});

test("Windows 句柄：无效句柄返回 image-not-found 且不调用 CloseHandle", () => {
	const fake = fakeWindowsKoffi({ handleResult: -1 });
	const handles = createWindowsImageHandles(fake.koffi);
	assert.throws(() => handles.openSync("C:\\ws\\pic.png"), /image-not-found/);
	assert.deepEqual(fake.calls.close, []);
});

test("Windows 句柄：pathOf 返回去 \\\\?\\ 的规范路径；UNC/设备/额外冒号/空/超界拒绝", () => {
	const ok = fakeWindowsKoffi({ finalPath: "\\\\?\\C:\\ws\\pic.png" });
	const handles = createWindowsImageHandles(ok.koffi);
	const opened = handles.openSync("C:\\ws\\pic.png");
	assert.equal(handles.pathOf(opened), "C:\\ws\\pic.png");
	assert.deepEqual(ok.calls.path[0], [42, 65536, 32768, 0]);

	for (const overrides of [
		{ pathCount: 0 },
		{ pathCount: 32768 },
		{ finalPath: "\\\\?\\UNC\\server\\share\\pic.png" },
		{ finalPath: "\\\\?\\C:\\ws\\a:b.png" },
		{ finalPath: "C:\\ws\\pic.png" },
		{ finalPath: "\\\\?\\Volume{123}\\pic.png" },
	]) {
		const fake = fakeWindowsKoffi(overrides);
		const h = createWindowsImageHandles(fake.koffi);
		const f = h.openSync("C:\\ws\\pic.png");
		assert.throws(() => h.pathOf(f), (err) => err?.code === "EACCES", JSON.stringify(overrides));
	}
});

test("Windows 句柄：ReadFile 返回字节数与失败语义", () => {
	const fake = fakeWindowsKoffi({ readBytes: Buffer.from("hello") });
	const handles = createWindowsImageHandles(fake.koffi);
	const opened = handles.openSync("C:\\ws\\pic.png");
	const buf = Buffer.alloc(5);
	assert.equal(handles.readSync(opened, buf, 0, 5), 5);
	assert.equal(buf.toString("utf8"), "hello");
	assert.equal(fake.calls.read[0][0], 42);
	assert.equal(fake.calls.read[0][2], 5);
	assert.equal(fake.calls.read[0][3], null);

	const failed = fakeWindowsKoffi({ readOk: false });
	const failHandles = createWindowsImageHandles(failed.koffi);
	const failOpened = failHandles.openSync("C:\\ws\\pic.png");
	assert.throws(() => failHandles.readSync(failOpened, Buffer.alloc(4), 0, 4), /read-failed/);
});

test("macOS 句柄：O_NOFOLLOW|O_NONBLOCK flags、F_GETPATH 解码与转发", () => {
	const fake = fakeMacKoffi({ path: "/Users/ws/pic.png" });
	const fs = fakeMacFs();
	const handles = createMacImageHandles(fake.koffi, fs);
	assert.ok(handles);
	assert.deepEqual(fake.calls.load, ["/usr/lib/libSystem.B.dylib"]);
	assert.match(fake.calls.signature, /^int fcntl\(int fd, int cmd, \.\.\.\)$/);
	const fd = handles.openSync("/Users/ws/pic.png");
	assert.equal(fd, 9);
	assert.deepEqual(fs.opened, [["/Users/ws/pic.png", 0 | 4 | 8]]);
	assert.equal(handles.pathOf(fd), "/Users/ws/pic.png");
	assert.deepEqual(fake.calls.fcntl[0], [9, 50, "void *", 1024]);
	assert.equal(handles.fstatSync(fd).size, 4);
	assert.equal(handles.fstatSync(fd).isFile(), true);
	handles.closeSync(fd);
	assert.deepEqual(fs.closed, [9]);
});

test("macOS 句柄：缺 O_NOFOLLOW 返回 null；fcntl 失败/空/NUL/非法 UTF-8 抛错", () => {
	const fake = fakeMacKoffi();
	assert.equal(createMacImageHandles(fake.koffi, fakeMacFs({ hasNoFollow: false })), null);

	for (const options of [
		{ result: 1 },
		{ throws: true },
		{ path: "" },
		{ raw: Buffer.alloc(1024, 0x61) },
		{ raw: Buffer.from([0xff, 0xfe]) },
	]) {
		const f = fakeMacKoffi(options);
		const handles = createMacImageHandles(f.koffi, fakeMacFs());
		const fd = handles.openSync("/Users/ws/pic.png");
		assert.throws(() => handles.pathOf(fd), JSON.stringify(options));
	}
});

test("工厂/平台：Linux 不触碰 koffi；加载/绑定失败返回 null；darwin 按 fs 注入", () => {
	let loaded = false;
	assert.equal(buildNativeImageHandles("linux", () => { loaded = true; throw new Error("koffi should not load"); }), null);
	assert.equal(loaded, false, "Linux 不得加载 koffi");
	assert.equal(buildNativeImageHandles("freebsd", () => { loaded = true; return {}; }), null);
	assert.equal(loaded, false);
	assert.equal(buildNativeImageHandles("win32", () => { throw new Error("missing-koffi"); }), null);
	assert.equal(buildNativeImageHandles("darwin", () => { throw new Error("missing-koffi"); }), null);

	const winFake = fakeWindowsKoffi();
	const win = buildNativeImageHandles("win32", () => winFake.koffi);
	assert.ok(win && typeof win.openSync === "function" && typeof win.pathOf === "function");
	const macFake = fakeMacKoffi({ path: "/Users/ws/pic.png" });
	const mac = buildNativeImageHandles("darwin", () => macFake.koffi, { fs: fakeMacFs() });
	assert.ok(mac && typeof mac.openSync === "function" && typeof mac.pathOf === "function");
	assert.equal(
		buildNativeImageHandles("darwin", () => macFake.koffi, { fs: fakeMacFs({ hasNoFollow: false }) }),
		null,
	);

	const original = Object.getOwnPropertyDescriptor(process, "platform");
	try {
		Object.defineProperty(process, "platform", { value: "linux", configurable: true });
		assert.equal(nativeImageHandles(), null, "Linux nativeImageHandles 返回 null 且不 require koffi");
	} finally {
		Object.defineProperty(process, "platform", original);
	}
});
