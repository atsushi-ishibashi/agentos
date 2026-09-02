// POSIX file-type bits carried in `st_mode`.
var S_IFMT = 61440;
var S_IFIFO = 4096;
var S_IFCHR = 8192;
var S_IFDIR = 16384;
var S_IFBLK = 24576;
var S_IFREG = 32768;
var S_IFLNK = 40960;
var S_IFSOCK = 49152;

// Host stat responses carry the entry type the VFS actually resolved as
// explicit `isDirectory` / `isSymbolicLink` booleans. Prefer those over the
// reported `mode` bits: mode bits observed through a stale network-filesystem
// attribute cache can be inconsistent (on 0.1.x, EFS intermittently reported
// the directory bit for a regular file, which made `Stats.isDirectory()` lie
// and failed guest edits with EISDIR), and some bridge backends send a
// permission-only mode with no type bits at all. Fall back to the mode bits
// whenever a hint is absent, so hosts that omit them keep POSIX behavior.
function _resolveStatTypeBits(mode, isDirectory, isSymbolicLink) {
  const modeType = mode & S_IFMT;
  if (isSymbolicLink === true) return S_IFLNK;
  if (isDirectory === true) return S_IFDIR;
  if (isDirectory === false && modeType === S_IFDIR) return S_IFREG;
  if (isSymbolicLink === false && modeType === S_IFLNK) return S_IFREG;
  if (modeType === 0 && (isDirectory === false || isSymbolicLink === false)) {
    return S_IFREG;
  }
  return modeType;
}

export {
  S_IFMT,
  S_IFIFO,
  S_IFCHR,
  S_IFDIR,
  S_IFBLK,
  S_IFREG,
  S_IFLNK,
  S_IFSOCK,
  _resolveStatTypeBits,
};
