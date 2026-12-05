import { readdir, realpath, stat } from "node:fs/promises";
import { join, parse, relative, sep } from "node:path";

/** `ancestor` equals `path` or contains it. */
function isAncestorOrSelf(ancestor: string, path: string) {
  const rel = relative(ancestor, path);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !parse(rel).root);
}

/**
 * Lists the files under `root` that `accept` keeps, as paths relative to
 * `root`, like `readdir(root, { recursive: true })` but safe with symbolic
 * links. Node's recursive `readdir` follows every link, so one pointing back
 * up the tree, such as a Wine prefix's `dosdevices/z:` → `/`, makes it walk the
 * same directories forever until the process runs out of memory.
 *
 * Linked directories are still followed, so a library made of links to other
 * folders keeps working, but each real directory is visited once, and links to
 * the filesystem root or to `root` and its ancestors are skipped. Unreadable
 * subdirectories are skipped; an unreadable `root` rejects.
 */
export async function listFiles(
  root: string,
  accept: (relativePath: string) => boolean = () => true
): Promise<string[]> {
  const rootReal = await realpath(root);
  const visited = new Set([rootReal]);
  const files: string[] = [];
  const pending: { dir: string; rel: string }[] = [{ dir: root, rel: "" }];

  for (let next = pending.pop(); next; next = pending.pop()) {
    let entries;
    try {
      entries = await readdir(next.dir, { withFileTypes: true });
    } catch (error) {
      if (next.dir === root) throw error;
      continue;
    }
    for (const entry of entries) {
      const path = join(next.dir, entry.name);
      const rel = next.rel ? join(next.rel, entry.name) : entry.name;
      let isDirectory = entry.isDirectory();
      if (entry.isSymbolicLink()) {
        let target;
        try {
          target = await realpath(path);
          isDirectory = (await stat(target)).isDirectory();
        } catch {
          continue; // dangling link
        }
        if (isDirectory) {
          if (target === parse(target).root || isAncestorOrSelf(target, rootReal)) continue;
          if (visited.has(target)) continue;
          visited.add(target);
        }
      } else if (isDirectory) {
        // A directory reached again through a linked path is not walked twice.
        const real = await realpath(path).catch(() => path);
        if (visited.has(real)) continue;
        visited.add(real);
      }
      if (isDirectory) pending.push({ dir: path, rel });
      else if (accept(rel)) files.push(rel);
    }
  }
  return files;
}
