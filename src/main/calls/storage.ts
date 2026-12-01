import { relocatedProfilePath } from "../profile-location";
import { matchingCachedTrack, bitrateKbps } from "../cache/matching-track";
import { registerShutdownTask } from "../lifecycle";
import { storageWritePath, writeStorageFile, flushStorageWrites } from "../legacy-webdata";
import { readDirectoryPreferences } from "../storage-directories";
import { FSWatcher, watch } from "node:fs";
import { copyFile, cp, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { dirname, extname, join, relative, resolve } from "node:path";

import { app, dialog, Notification } from "electron";
import mime from "mime";
import { MetaPicture, MusicFile } from "music-tag-native";

import {
  data as dataDir,
  defaultCache,
  download,
  downloadTemp,
  setCachePath,
  setDownloadPath,
} from "../folders";
import { registerCallHandler } from "../calls";
import { fileExists, isFileNotFound, isWritableDir, move } from "../util/fs";
import { isMusicFile } from "../util/musicFile";
import { normalizePath, sanitizeRelativePath } from "../util/path";
import { sendIfAlive } from "../util/send";
import { webDb } from "../database";
import {
  CacheTrackMeta,
  type PlayCacheConfig,
  type PlayCacheInfo,
} from "../cache/PlayCacheManager";
import createCacheManager, { lyricCacheManager, playCacheManager } from "../cache";
import { toError } from "@shared/util";
import { ID3JsonToComment } from "../id3";
import globalLogger from "../logger";

registerShutdownTask({ name: "legacy-webdata-writes", timeoutMs: 3000, run: flushStorageWrites });

import {
  readDownloadedMusicInfo as readMusicInfo,
  type DownloadScannerItem,
} from "../downloaded-music";

async function readDownloadedMusicInfo(file: string, base?: string) {
  const filePath = normalizePath(base ?? "", file);
  try {
    return await readMusicInfo(file, filePath);
  } catch (error) {
    globalLogger.error(
      { name: "music-info-reader", file: filePath, err: error },
      "Error reading music tags"
    );
    return;
  }
}

/**
 * Default download directory, honouring Flatpak's sandbox where only the
 * app-specific directory is writable.
 */
function getDefaultDownloadDir(): string {
  if (process.env.FLATPAK_ID) {
    // We store to only writable path in Flatpak
    return resolve(app.getPath("home"), ".var", "app", process.env.FLATPAK_ID, "downloads");
  }
  return resolve(app.getPath("downloads"), "CloudMusic");
}

let downloadDirWatcher: FSWatcher | null = null;
registerCallHandler<[string, string, string], [string, string]>(
  "storage.init",
  async (event, downloadDir, someNumStr, cacheDir) => {
    const preferences = await readDirectoryPreferences(join(dataDir, "storage-directories.json"));
    if (preferences.download)
      preferences.download = relocatedProfilePath(preferences.download, dataDir);
    if (preferences.cache) preferences.cache = relocatedProfilePath(preferences.cache, dataDir);
    downloadDir = relocatedProfilePath(preferences.download || downloadDir, dataDir);
    cacheDir = relocatedProfilePath(preferences.cache || cacheDir, dataDir);
    if (preferences.download && !(await isWritableDir(preferences.download, true))) {
      dialog.showErrorBox(
        "下载目录不可写",
        `无法写入 ${preferences.download}，请检查挂载或权限后重试。`
      );
      throw new Error("已配置的下载目录不可写。");
    }
    if (preferences.cache && !(await isWritableDir(preferences.cache, true))) {
      dialog.showErrorBox(
        "缓存目录不可写",
        `无法写入 ${preferences.cache}，请检查挂载或权限后重试。`
      );
      throw new Error("已配置的缓存目录不可写。");
    }
    if (downloadDir) downloadDir = normalizePath(downloadDir);
    if (cacheDir) cacheDir = normalizePath(cacheDir);
    if (!downloadDir || !(await isWritableDir(downloadDir, true))) {
      downloadDir = getDefaultDownloadDir();
      if (!(await isWritableDir(downloadDir, true))) {
        new Notification({
          title: "Better Orpheus",
          body: "默认下载目录不可写，下载功能可能无法正常使用",
        }).show();
      }
    }
    if (!cacheDir || !(await isWritableDir(cacheDir, true))) {
      cacheDir = defaultCache;
      if (!(await isWritableDir(cacheDir, true))) {
        dialog.showErrorBox("Better Orpheus", "缓存目录不可写，Better Orpheus 将退出。");
        app.quit();
        return [downloadDir, cacheDir];
      }
    }
    setDownloadPath(downloadDir);
    setCachePath(cacheDir);
    createCacheManager();

    if (downloadDirWatcher !== null) {
      downloadDirWatcher.close();
      downloadDirWatcher = null;
    }

    try {
      const watcher = watch(
        downloadDir,
        {
          recursive: true,
          ignore: (path) => !isMusicFile(path),
        },
        async (eventType, filename) => {
          if (filename && !(await fileExists(join(downloadDir, filename)))) {
            sendIfAlive(event.sender, "channel.call", "storage.onfiledeleted", filename);
          }
        }
      );
      watcher.on("error", (err) => {
        LOGGER.error({ err }, "Download directory watcher encountered error");
      });
      downloadDirWatcher = watcher;
    } catch (err) {
      LOGGER.error({ err: toError(err) }, "Cannot monitor download dir");
    }

    LOGGER.info({ downloadDir, cacheDir }, "Storage initialized");
    return [downloadDir, cacheDir];
  }
);

registerCallHandler<[string, string, boolean, string], void>(
  "storage.readfromfile",
  async (event, taskId, path) => {
    const filePath = sanitizeRelativePath(dataDir, path);
    if (filePath === false) {
      throw new Error(`Forbidden file path access attempt: ${path}`);
    }
    try {
      const fileContent = await readFile(filePath);
      sendIfAlive(
        event.sender,
        "channel.call",
        "storage.onreadfromfiledone",
        taskId,
        0,
        fileContent.toString("utf-8")
      );
    } catch {
      // -2: Not Found
      sendIfAlive(event.sender, "channel.call", "storage.onreadfromfiledone", taskId, -2);
    }
  }
);

registerCallHandler<[string, string], void>("storage.execsql", async (event, taskId, sql) => {
  try {
    const execResult = await webDb.executeSql(sql);
    sendIfAlive(event.sender, "channel.call", "storage.onexecsqldone", taskId, ...execResult);
  } catch (error) {
    LOGGER.error({ sql, err: error }, "Error executing SQL");
    sendIfAlive(
      event.sender,
      "channel.call",
      "storage.onexecsqldone",
      taskId,
      1,
      undefined,
      [0, 0, 0]
    );
  }
});

registerCallHandler<[string, string], void>(
  "storage.exectransaction",
  async (event, taskId, sql) => {
    try {
      const execResult = await webDb.executeTransaction(sql);
      sendIfAlive(event.sender, "channel.call", "storage.onexecsqldone", taskId, ...execResult);
    } catch (error) {
      LOGGER.error({ sql, err: error }, "Error executing SQL transaction");
      sendIfAlive(
        event.sender,
        "channel.call",
        "storage.onexecsqldone",
        taskId,
        1,
        undefined,
        [0, 0, 0]
      );
    }
  }
);

registerCallHandler<[string, string, string, string, boolean, "abs" | "rel"], void>(
  "storage.savetofile",
  async (event, taskId, content, mode, path, alone, type) => {
    const filePath = storageWritePath(dataDir, path, type);

    try {
      await writeStorageFile(filePath, content);
      sendIfAlive(event.sender, "channel.call", "storage.onsavetofiledone", taskId, 0);
    } catch (error) {
      sendIfAlive(
        event.sender,
        "channel.call",
        "storage.onsavetofiledone",
        taskId,
        -1,
        toError(error).message
      );
    }
  }
);

registerCallHandler<[string, "abs" | "rel", "", string, boolean], void>(
  "storage.deletefile",
  async (event, taskId, type, emptyStr, path /* , deleteEmptyDir */) => {
    let filePath: string;
    if (type === "rel") {
      const p = sanitizeRelativePath(dataDir, path);
      if (p === false) {
        throw new Error(`Forbidden file path access attempt: ${path}`);
      }
      filePath = p;
    } else {
      filePath = normalizePath(path);
    }

    try {
      await rm(filePath);
      sendIfAlive(event.sender, "channel.call", "storage.ondeletefilesdone", taskId, 0, [filePath]);
    } catch (err) {
      if (isFileNotFound(err)) {
        sendIfAlive(
          event.sender,
          "channel.call",
          "storage.ondeletefilesdone",
          taskId,
          1,
          undefined
        );
        return;
      }
      LOGGER.error({ file: filePath, err }, "Failed to delete file");
      sendIfAlive(event.sender, "channel.call", "storage.ondeletefilesdone", taskId, 2, undefined);
    }
  }
);

registerCallHandler<[string, { id: string; path: string }[], string], void>(
  "storage.checkFilesExist",
  async (event, taskId, files, basePath) => {
    const results = await Promise.all(
      files.map(async (file) => {
        const filePath = normalizePath(basePath, file.path);
        return {
          id: file.id,
          exists: await fileExists(filePath),
        };
      })
    );
    sendIfAlive(event.sender, "channel.call", "storage.oncheckfilesexist", taskId, true, results);
  }
);

// Fires `storage.ondownloadscanner` progressively with batches of
// `DownloadScannerItem[]` up to `limit` items per batch.
registerCallHandler<[string, boolean, string, number, string[]], void>(
  "storage.downloadscanner",
  (event, path, recursive, emptyStr, limit, excludes) => {
    void (async () => {
      path = normalizePath(path);
      const excludeSet = new Set(excludes.map((p) => normalizePath(path, p)));
      const batch: DownloadScannerItem[] = [];
      let scanned = 0;

      const flush = () => {
        if (batch.length > 0) {
          sendIfAlive(event.sender, "channel.call", "storage.ondownloadscanner", batch.splice(0));
        }
      };

      try {
        const entries = await readdir(path, { recursive, withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory()) {
            continue;
          }

          if (!isMusicFile(entry.name)) continue;

          const fullPath = normalizePath(entry.parentPath, entry.name);
          if (excludeSet.has(fullPath)) continue;

          const relToBase = relative(path, fullPath);
          const info = await readDownloadedMusicInfo(relToBase, path);
          if (!info) continue;

          batch.push(info);
          scanned++;
          if (batch.length >= limit) flush();
        }

        flush();
        LOGGER.info({ path, scanned }, "Download scan finished");
      } catch (err) {
        LOGGER.error({ path, err }, "Error when scanning downloads");
      }
    })();
  }
);

registerCallHandler<[], void>("storage.queryCacheTracks", async (event) => {
  if (!playCacheManager) return;
  const wnd = event.sender;
  if (!wnd) return;
  const tracks = await playCacheManager.queryCacheTracks();
  wnd.send("channel.call", "storage.onquerycachetracks", tracks);
  return;
});

// 2.x uses an event-based plural API, distinct from the 3.x RPC below.
registerCallHandler<[string, { songId: string; bitrate: number; md5?: string }], void>(
  "storage.queryNewCacheTracks",
  async (event, taskId, query) => {
    let tracks: CacheTrackMeta[] = [];
    try {
      const cached = await matchingCachedTrack(playCacheManager, query);
      if (cached) tracks = [{ ...cached.meta, bitrate: bitrateKbps(cached.meta.bitrate) }];
    } catch (error) {
      LOGGER.warn({ err: toError(error) }, "Legacy cache lookup failed; using online source");
    }
    if (!event.sender.isDestroyed())
      event.sender.send("channel.call", "storage.onquerynewcachetracks", taskId, tracks);
  }
);

registerCallHandler<
  [
    {
      trackId: string;
      bitrate: number;
      md5: string;
    },
  ],
  [CacheTrackMeta | null]
>("storage.queryNewCacheTrack", async (event, track) => {
  if (!playCacheManager) return [null];
  const wnd = event.sender;
  if (!wnd) return [null];
  const cachedTrack = await playCacheManager.getCachedTrack(track.trackId);
  if (
    !cachedTrack ||
    track.bitrate !== cachedTrack.meta.bitrate ||
    (track.md5 && track.md5 !== cachedTrack.meta.md5)
  )
    return [null];
  return [cachedTrack.meta];
});

registerCallHandler<[PlayCacheConfig], void>("storage.setPlayCacheConfig", (event, config) => {
  playCacheManager?.setConfig(config);
});

registerCallHandler<[], [PlayCacheInfo | undefined]>("storage.playCacheInfo", async () => {
  const info = await playCacheManager?.getInfo();
  return [info];
});

registerCallHandler<[""], [boolean]>("storage.clearCache", async () => {
  if (!playCacheManager) return [false];
  try {
    await playCacheManager.clearAll();
    return [true];
  } catch {
    return [false];
  }
});

registerCallHandler<[string], void>("storage.getTempFile", async (event, songId) => {
  let content = "";
  try {
    content = (await lyricCacheManager?.get(songId)) ?? "";
  } catch (error) {
    LOGGER.error({ songId, err: error }, "Error reading temp file");
  }
  sendIfAlive(
    event.sender,
    "channel.call",
    "storage.ongettempfile",
    songId,
    content ? 0 : 404,
    content
  );
});

registerCallHandler<[string, string, string], void>(
  "storage.updatetemp",
  async (event, songId, content, type) => {
    if (!lyricCacheManager) return;

    if (type !== "text/plain") {
      LOGGER.error({ type }, "Unsupported temp file type");
      return;
    }

    try {
      await lyricCacheManager.set(songId, content);
    } catch (error) {
      LOGGER.error({ songId, err: error }, "Error writing temp file");
    }
  }
);

registerCallHandler<[string], [boolean]>("storage.testwriteable", async (event, path) => {
  return [await isWritableDir(normalizePath(path))];
});

registerCallHandler<[string, "abs" | "rel", "", string], void>(
  "storage.listFile",
  (event, taskId, type, emptyStr, path) => {
    let filePath: string;
    if (type === "rel") {
      const p = sanitizeRelativePath(dataDir, path);
      if (p === false) {
        throw new Error(`Forbidden file path access attempt: ${path}`);
      }
      filePath = p;
    } else {
      filePath = path;
    }
    readdir(filePath, { withFileTypes: true })
      .then((dirents) => {
        const files = dirents.map((dirent) => ({
          name: dirent.name,
          path: join(filePath, dirent.name),
          type: dirent.isDirectory() ? "directory" : "file",
        }));
        sendIfAlive(event.sender, "channel.call", "storage.onlistfile", taskId, 0, files);
      })
      .catch((error) => {
        LOGGER.error({ path: filePath }, "Error listing files: %s", error);
        // TODO: Some error code?
        sendIfAlive(event.sender, "channel.call", "storage.onlistfile", taskId, 1, []);
      });
  }
);

// Those fields that marked as optional are missing from private cloud files, same goes to `mediaPath` and `imagePath` below
type AddId3Request = {
  encrypt?: boolean; // Should use .ncm format
  image_rel_path: string;
  media_rel_path: string;
  talb?: string; // Track album
  tit2?: string; // Track title
  tpe1?: string | string[]; // Track artists, an array if podcast
  tpos?: string; // Disc number
  trck?: string; // Track pos
};
// `mediaInfo` is saved to comment, with encryption (enData using its own key), prefixed with `163 key(Don't modify):`
// Reply with `storage.onaddid3done`
// - taskId
// - code? 1
// - final media path relative to download path
registerCallHandler<[string, string, string | "", string | "", AddId3Request], void>(
  "storage.addid3",
  (event, taskId, mediaPath, imagePath, mediaInfo, id3Info) => {
    // Don't block the call.
    (async () => {
      mediaPath = normalizePath(mediaPath);

      const { talb, tit2, tpe1, tpos, trck } = id3Info;

      const hasID3Meta =
        talb !== undefined &&
        tit2 !== undefined &&
        tpe1 !== undefined &&
        tpos !== undefined &&
        trck !== undefined;
      let taggedFile: MusicFile | null = null;
      let imageFullPath: string | null = null;

      // Throws when a tag has no mapping for a field.
      // Must not lose the downloaded file: fall back to an untagged copy.
      try {
        if (hasID3Meta || imagePath || mediaInfo) {
          taggedFile = await MusicFile.load(mediaPath);

          if (hasID3Meta) {
            taggedFile.album = talb;
            taggedFile.title = tit2;
            taggedFile.artist = typeof tpe1 === "string" ? tpe1 : tpe1.join(",");

            const disc = Number.parseInt(tpos, 10);
            const track = Number.parseInt(trck, 10);

            // Track/disc are optional; skip them when absent or unsupported.
            try {
              if (disc > 0) taggedFile.discNumber = disc;
            } catch (err) {
              LOGGER.warn({ err: toError(err), mediaPath }, "Failed to write disc number");
            }
            try {
              if (track > 0) taggedFile.trackNumber = track;
            } catch (err) {
              LOGGER.warn({ err: toError(err), mediaPath }, "Failed to write track number");
            }
          }

          if (imagePath) {
            imageFullPath = normalizePath(downloadTemp, imagePath);
            const mimeType = mime.getType(imageFullPath);
            if (mimeType) {
              try {
                const imageData = await readFile(imageFullPath);
                taggedFile.pictures = [new MetaPicture(mimeType, imageData)];
              } catch (err) {
                LOGGER.error(
                  { err: toError(err), mediaPath, imagePath: imageFullPath },
                  "Failed to insert cover art to media file"
                );
              }
            }
          }

          if (mediaInfo) {
            try {
              taggedFile.comment = ID3JsonToComment(mediaInfo);
            } catch (err) {
              LOGGER.warn({ err: toError(err), mediaPath }, "Failed to write comment metadata");
            }
          }
        }
      } catch (err) {
        LOGGER.warn(
          { err: toError(err), mediaPath },
          "Failed to write metadata; saving the media file without tags"
        );
        taggedFile = null;
      }

      let relPath = id3Info.media_rel_path;
      if (relPath.endsWith(".ncm")) {
        // Current we don't know what's .ncm format, just rename to the original extension
        const originalExt = extname(mediaPath);
        relPath = relPath.slice(0, -4) + originalExt;
      }

      const finalPath = normalizePath(download, relPath);
      await mkdir(dirname(finalPath), { recursive: true });
      if (taggedFile) {
        try {
          await taggedFile.save(finalPath);
        } catch (err) {
          LOGGER.error(
            { err: toError(err), mediaPath, finalPath },
            "Failed to save tagged media; copying the media file without tags"
          );
          await cp(mediaPath, finalPath);
        }
      } else {
        await cp(mediaPath, finalPath);
      }

      if (imageFullPath) await rm(imageFullPath, { force: true });
      await rm(mediaPath, { force: true });

      LOGGER.debug({ taskId, path: relPath }, "ID3 tag written");
      sendIfAlive(event.sender, "channel.call", "storage.onaddid3done", taskId, 1, relPath);
    })().catch((err) => {
      LOGGER.error({ err: toError(err) }, "Failed to write ID3 tag");
      sendIfAlive(event.sender, "channel.call", "storage.onaddid3done", taskId, 0);
    });
  }
);

async function handleFileBatch(
  type: "copy" | "move",
  event: Electron.IpcMainInvokeEvent,
  srcPaths: string[],
  destPaths: string[]
) {
  if (srcPaths.length !== destPaths.length) {
    LOGGER.error({ type, srcPaths, destPaths }, "Mismatch srcPaths and destPaths");
    return;
  }

  let processedCount = 0;
  let lastSrc: string | null = null;
  let lastDest: string | null = null;

  try {
    await Promise.all(
      srcPaths.map(async (src, index) => {
        src = normalizePath(src);
        const dest = normalizePath(destPaths[index]);
        await mkdir(dirname(dest), { recursive: true });
        try {
          if (type === "copy") await copyFile(src, dest);
          else await move(src, dest);
        } catch (err) {
          // Simply no-op if source doesn't exist
          if (!isFileNotFound(err)) {
            throw err;
          }
        }
        processedCount++;
        lastSrc = src;
        lastDest = dest;
        sendIfAlive(event.sender, "channel.call", `storage.on${type}process`, {
          code: 0,
          state: srcPaths.length - processedCount,
          errcode: 0,
          remain: srcPaths.length - processedCount,
          process: processedCount / srcPaths.length,
          src,
          dst: dest,
        });
      })
    );
    LOGGER.info({ type, count: srcPaths.length }, "Batch file operation finished");
  } catch (error) {
    LOGGER.error({ type, err: error }, "Error when doing batch file ops");
    sendIfAlive(event.sender, "channel.call", `storage.on${type}process`, {
      code: 1,
      state: srcPaths.length - processedCount,
      errcode: 1,
      remain: 0,
      process: processedCount / srcPaths.length,
      src: lastSrc || "",
      dst: lastDest || "",
    });
    return;
  }
}

registerCallHandler<["copy", "abs", "", string[], "abs", "", string[]], void>(
  "storage.copyfiles",
  async (event, type, srcType, emptyStr1, srcPaths, destType, emptyStr2, destPaths) => {
    if (type !== "copy" || srcType !== "abs" || destType !== "abs") {
      LOGGER.warn({ type, srcType, destType }, "Unsupported file operation type");
      return;
    }

    void handleFileBatch("copy", event, srcPaths, destPaths);
  }
);

registerCallHandler<["move", "abs", "", string[], "abs", "", string[]], void>(
  "storage.movefiles",
  async (event, type, srcType, emptyStr1, srcPaths, destType, emptyStr2, destPaths) => {
    if (type !== "move" || srcType !== "abs" || destType !== "abs") {
      LOGGER.warn({ type, srcType, destType }, "Unsupported file operation type");
      return;
    }

    void handleFileBatch("move", event, srcPaths, destPaths);
  }
);
