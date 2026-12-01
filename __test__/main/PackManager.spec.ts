import { vol } from "memfs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  downloadInstaller: vi.fn(),
  importInstaller: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock("node:fs/promises");
vi.mock("electron", () => ({
  net: { fetch: hoisted.fetch },
  session: { defaultSession: { getUserAgent: () => "test-agent" } },
}));
vi.mock("../../src/main/folders", () => ({ pack: "/pack", tempDir: "/tmp-dir" }));
vi.mock("../../src/main/packs/download-installer", () => ({
  downloadInstaller: hoisted.downloadInstaller,
}));
vi.mock("../../src/main/packs/import-installer", () => ({
  importInstaller: hoisted.importInstaller,
}));

import packManager from "../../src/main/pack";

function temporaryEntries() {
  return vol.existsSync("/tmp-dir") ? vol.readdirSync("/tmp-dir") : [];
}

beforeEach(() => {
  vol.reset();
  vi.clearAllMocks();
  hoisted.downloadInstaller.mockImplementation(async (_url: string, destination: string) => {
    vol.writeFileSync(destination, "MZ");
  });
  hoisted.importInstaller.mockResolvedValue(undefined);
});

describe("PackManager.downloadPackage cancellation", () => {
  it("passes the abort signal to the installer download", async () => {
    const controller = new AbortController();

    await packManager.downloadPackage(undefined, controller.signal);

    expect(hoisted.downloadInstaller.mock.calls[0]?.[3]).toBe(controller.signal);
  });

  it("stops before importing when cancelled while downloading", async () => {
    const controller = new AbortController();
    hoisted.downloadInstaller.mockImplementation(async (_url: string, destination: string) => {
      vol.writeFileSync(destination, "MZ");
      controller.abort();
    });

    await expect(packManager.downloadPackage(undefined, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });

    expect(hoisted.importInstaller).not.toHaveBeenCalled();
    expect(temporaryEntries()).toEqual([]);
  });

  it("removes the temporary installer when the download fails", async () => {
    hoisted.downloadInstaller.mockRejectedValue(new Error("network"));

    await expect(packManager.downloadPackage()).rejects.toThrow("network");

    expect(hoisted.importInstaller).not.toHaveBeenCalled();
    expect(temporaryEntries()).toEqual([]);
  });

  it("imports the downloaded installer into the package directory", async () => {
    const onProgress = vi.fn();

    await packManager.downloadPackage(onProgress);

    const installer = hoisted.downloadInstaller.mock.calls[0]?.[1] as string;
    expect(hoisted.importInstaller).toHaveBeenCalledWith(installer, "/pack", onProgress);
    expect(temporaryEntries()).toEqual([]);
  });
});
