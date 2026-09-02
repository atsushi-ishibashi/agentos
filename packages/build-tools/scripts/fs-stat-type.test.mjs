import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { build } from "esbuild";

const S_IFIFO = 0o010000;
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;
const S_IFSOCK = 0o140000;

async function loadResolveStatTypeBits() {
	const result = await build({
		bundle: true,
		format: "iife",
		stdin: {
			contents: `
				import { _resolveStatTypeBits } from "./bridge-src/builtins/fs-stat-type.ts";
				globalThis.resolveStatTypeBits = _resolveStatTypeBits;
			`,
			resolveDir: new URL("../", import.meta.url).pathname,
		},
		write: false,
	});
	const context = vm.createContext({});
	vm.runInContext(result.outputFiles[0].text, context);
	return (mode, isDirectory, isSymbolicLink) => {
		context.__args = [mode, isDirectory, isSymbolicLink];
		return vm.runInContext("resolveStatTypeBits(...__args)", context);
	};
}

test("host entry-type hints win over the reported mode bits", async () => {
	const resolve = await loadResolveStatTypeBits();

	// Regular file whose mode bits carried the directory bit, as seen through a
	// stale NFS/EFS attribute cache. This is what made edits fail with EISDIR.
	assert.equal(resolve(S_IFDIR | 0o644, false, false), S_IFREG);
	// Directory whose mode bits lost the directory bit.
	assert.equal(resolve(S_IFREG | 0o755, true, false), S_IFDIR);
	// Symlink reported with permission-only mode bits.
	assert.equal(resolve(0o777, false, true), S_IFLNK);
	// Regular file reported with permission-only mode bits.
	assert.equal(resolve(0o644, false, false), S_IFREG);
	// A symlink hint outranks a stale directory bit.
	assert.equal(resolve(S_IFDIR | 0o777, false, true), S_IFLNK);
});

test("mode bits decide the type when a hint is absent", async () => {
	const resolve = await loadResolveStatTypeBits();

	assert.equal(resolve(S_IFDIR | 0o755, undefined, undefined), S_IFDIR);
	assert.equal(resolve(S_IFREG | 0o644, undefined, undefined), S_IFREG);
	assert.equal(resolve(S_IFLNK | 0o777, undefined, undefined), S_IFLNK);
	assert.equal(resolve(S_IFIFO | 0o644, undefined, undefined), S_IFIFO);
	// No type bits and no hints stays "unknown" rather than guessing a file.
	assert.equal(resolve(0, undefined, undefined), 0);
	// A present hint never rewrites an unrelated type it does not contradict.
	assert.equal(resolve(S_IFSOCK | 0o644, false, undefined), S_IFSOCK);
	assert.equal(resolve(S_IFLNK | 0o777, false, undefined), S_IFLNK);
	assert.equal(resolve(S_IFDIR | 0o755, undefined, false), S_IFDIR);
});
