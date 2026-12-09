<script lang="ts">
  import { onDestroy } from "svelte";
  import * as Dialog from "$lib/components/ui/dialog";
  import { Button, buttonVariants } from "$lib/components/ui/button";
  import { Checkbox } from "$lib/components/ui/checkbox";
  import { Input } from "$lib/components/ui/input";
  import { Label } from "$lib/components/ui/label";
  import { getBridge } from "$lib/bridge";
  import { cn } from "$lib/utils";
  import type { ManageContract } from "@shared/contracts/manage-api";
  import type { NativePluginsOverview } from "@shared/types/manage";

  const api = getBridge<ManageContract>("manage");

  let overview = $state<NativePluginsOverview | null>(null);
  let loadError = $state("");
  let actionError = $state("");
  let busy = $state(false);
  let confirmOpen = $state(false);
  let rebuildOpen = $state(false);
  let wineBinary = $state("");
  let prefixSize = $state<number | null | undefined>(undefined);

  async function refresh(syncWineBinary = false) {
    try {
      overview = await api.nativePlugins.overview();
      if (syncWineBinary)
        wineBinary = overview.wineBinary === overview.defaultWineBinary ? "" : overview.wineBinary;
      loadError = "";
    } catch {
      loadError = "获取原生插件状态失败。";
    }
  }

  async function run(action: () => Promise<unknown>) {
    busy = true;
    actionError = "";
    try {
      await action();
    } catch (error) {
      actionError = `操作失败：${String(error)}`;
    } finally {
      busy = false;
      await refresh();
    }
  }

  async function measurePrefix() {
    prefixSize = undefined;
    prefixSize = await api.nativePlugins.prefixSize();
  }

  function formatSize(bytes: number) {
    return bytes >= 1024 ** 3
      ? `${(bytes / 1024 ** 3).toFixed(2)} GB`
      : `${(bytes / 1024 ** 2).toFixed(0)} MB`;
  }

  const statusText: Record<NativePluginsOverview["plugins"][number]["status"], string> = {
    off: "未启用",
    pending: "重新加载主界面后启动",
    ready: "运行中",
    failed: "加载失败",
    skipped: "已跳过",
    unavailable: "不可用",
  };

  void refresh(true).then(() => {
    if (overview?.prefix.ready) void measurePrefix();
  });
  // Hosts can crash or finish starting while the panel is open.
  const timer = setInterval(() => void refresh(), 3000);
  onDestroy(() => clearInterval(timer));
</script>

<div class="mt-4 rounded-lg border p-4">
  <h2 class="font-semibold">Windows 原生插件（Wine）</h2>
  <p class="mt-1 text-sm text-gray-600">
    部分插件附带 Windows DLL。启用后，Better Orpheus 会用 Wine 运行插件内的 DLL，
    使其无需专门适配即可使用。
  </p>
  <p class="mt-1 text-sm text-amber-700 dark:text-amber-400">
    原生插件以你的用户身份运行任意 Windows 代码，请只对你信任的插件启用。
  </p>

  {#if loadError}
    <p class="mt-2 text-sm text-red-500">{loadError}</p>
  {:else if !overview}
    <p class="mt-2 text-sm text-gray-600">正在检测…</p>
  {:else}
    {@const o = overview}
    <Label
      class="mt-3 flex items-start gap-3 rounded-lg border p-3 hover:bg-accent/50 has-aria-checked:border-blue-600 has-aria-checked:bg-blue-50 dark:has-aria-checked:border-blue-900 dark:has-aria-checked:bg-blue-950"
    >
      <Checkbox
        disabled={busy || (!o.enabled && (!o.wine.ok || !o.hostBinaries.x64))}
        bind:checked={
          () => o.enabled,
          (value) => {
            if (value) confirmOpen = true;
            else void run(() => api.nativePlugins.setEnabled(false));
          }
        }
        class="data-[state=checked]:border-blue-600 data-[state=checked]:bg-blue-600 data-[state=checked]:text-white dark:data-[state=checked]:border-blue-700 dark:data-[state=checked]:bg-blue-700"
      />
      <div class="grid gap-1.5 font-normal">
        <p class="text-sm leading-none font-medium">启用 Windows 原生插件支持</p>
        <p class="text-sm text-muted-foreground">
          开启后在下次加载主界面时生效；关闭后立即停止所有 Wine 进程。
        </p>
        {#if o.envOverride}
          <p class="text-sm text-muted-foreground">
            已通过环境变量 BETTER_ORPHEUS_NATIVE_PLUGINS=1 强制开启。
          </p>
        {/if}
      </div>
    </Label>

    {#if o.needsReload}
      <div
        class="mt-3 flex items-center justify-between gap-3 rounded-lg border border-blue-600 bg-blue-50 p-3 text-sm dark:border-blue-900 dark:bg-blue-950"
      >
        <span>设置已更改，重新加载主界面后生效。</span>
        <Button size="sm" disabled={busy} onclick={() => run(() => api.nativePlugins.reloadPage())}
          >重新加载主界面</Button
        >
      </div>
    {/if}

    <h3 class="mt-4 text-sm font-semibold">运行环境</h3>
    <dl class="mt-1 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
      <dt class="text-gray-600">Wine</dt>
      <dd class={o.wine.ok ? "" : "text-red-500"}>
        {o.wine.ok ? o.wine.version : (o.wine.message ?? "不可用")}
      </dd>
      <dt class="text-gray-600">宿主程序</dt>
      <dd class={o.hostBinaries.x64 ? "" : "text-red-500"}>
        {o.hostBinaries.x64 ? "已就绪" : "缺失"}
      </dd>
      <dt class="text-gray-600">32 位插件</dt>
      <dd class={o.hostBinaries.x86 ? "" : "text-red-500"}>
        {o.hostBinaries.x86 ? "支持" : "缺少 32 位宿主程序"}
      </dd>
      <dt class="text-gray-600">Wine prefix</dt>
      <dd class="break-all">
        {o.prefix.ready ? o.prefix.path : "未创建（首次启用时创建）"}
        {#if o.prefix.ready}
          <span class="text-gray-600">
            · {prefixSize === undefined
              ? "正在计算占用…"
              : prefixSize === null
                ? "不存在"
                : formatSize(prefixSize)}
          </span>
        {/if}
      </dd>
    </dl>

    <Label
      class="mt-3 flex items-start gap-3 rounded-lg border p-3 hover:bg-accent/50 has-aria-checked:border-blue-600 has-aria-checked:bg-blue-50 dark:has-aria-checked:border-blue-900 dark:has-aria-checked:bg-blue-950"
    >
      <Checkbox
        disabled={busy}
        bind:checked={
          () => o.pipeBridge.enabled,
          (value) => void run(() => api.nativePlugins.setPipeBridge(value))
        }
        class="data-[state=checked]:border-blue-600 data-[state=checked]:bg-blue-600 data-[state=checked]:text-white dark:data-[state=checked]:border-blue-700 dark:data-[state=checked]:bg-blue-700"
      />
      <div class="grid gap-1.5 font-normal">
        <p class="text-sm leading-none font-medium">Discord 管道桥</p>
        <p class="text-sm text-muted-foreground">
          让原生插件通过 Windows 命名管道连接本机的 Discord（Discord RPC 状态）。
        </p>
        {#if o.active && o.pipeBridge.enabled}
          <p class="text-sm text-muted-foreground">
            {o.pipeBridge.running
              ? o.pipeBridge.pipes.length
                ? `运行中，已连接到 ${o.pipeBridge.pipes.join("、")}`
                : "运行中，未检测到 Discord"
              : "未运行"}
          </p>
        {/if}
      </div>
    </Label>

    <form
      class="mt-3 flex items-center gap-2"
      onsubmit={(event) => {
        event.preventDefault();
        void run(async () => {
          await api.nativePlugins.setWineBinary(wineBinary);
          await refresh(true);
        });
      }}
    >
      <Input
        class="h-8 max-w-80 text-sm"
        placeholder={o.defaultWineBinary === "wine"
          ? "wine（留空使用 PATH 中的 wine）"
          : `留空使用内置的 Wine（${o.defaultWineBinary}）`}
        bind:value={wineBinary}
        disabled={busy}
      />
      <Button type="submit" size="sm" variant="outline" disabled={busy}>保存 Wine 路径</Button>
    </form>

    <h3 class="mt-4 text-sm font-semibold">原生插件</h3>
    {#if o.plugins.length}
      <div class="mt-1 divide-y">
        {#each o.plugins as plugin (plugin.slug)}
          <div class="flex flex-wrap items-center gap-3 py-2 text-sm">
            <Label class="flex min-w-0 flex-1 items-center gap-2 font-normal">
              <Checkbox
                disabled={busy}
                bind:checked={
                  () => !plugin.disabled,
                  (value) =>
                    void run(() => api.nativePlugins.setPluginDisabled(plugin.slug, !value))
                }
              />
              <span class="break-all">{plugin.name}</span>
              <span class="text-gray-600">{plugin.arch ?? "未知架构"}</span>
            </Label>
            <span
              class={plugin.status === "ready"
                ? "text-green-700 dark:text-green-400"
                : plugin.status === "failed" || plugin.status === "unavailable"
                  ? "text-red-500"
                  : "text-gray-600"}
              title={plugin.message}
            >
              {plugin.disabled ? "已禁用原生部分" : statusText[plugin.status]}
            </span>
            {#if o.active && !plugin.disabled && (plugin.status === "ready" || plugin.status === "failed")}
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onclick={() => run(() => api.nativePlugins.restart(plugin.slug))}>重启</Button
              >
            {/if}
            {#if plugin.message && !plugin.disabled}
              <p class="w-full text-xs break-all text-gray-600">{plugin.message}</p>
            {/if}
          </div>
        {/each}
      </div>
      <!-- <p class="mt-1 text-xs text-gray-600">
        取消勾选会立即停止该插件的原生部分，插件的界面部分仍会加载。重启会重新加载主界面。
      </p> -->
    {:else}
      <p class="mt-1 text-sm text-gray-600">没有安装带原生 DLL 的插件。</p>
    {/if}

    <div class="mt-4 flex gap-2">
      <Button size="sm" variant="outline" disabled={busy} onclick={() => api.openLogFolder()}
        >打开日志目录</Button
      >
      <Button
        size="sm"
        variant="outline"
        disabled={busy || !o.prefix.ready}
        onclick={() => (rebuildOpen = true)}>重建 Wine prefix</Button
      >
    </div>
  {/if}
  {#if actionError}<p class="mt-2 text-sm text-red-500">{actionError}</p>{/if}
</div>

<Dialog.Root bind:open={confirmOpen}>
  <Dialog.Content>
    <Dialog.Header>
      <Dialog.Title>启用 Windows 原生插件支持？</Dialog.Title>
      <Dialog.Description>
        原生插件附带的 Windows DLL 将通过 Wine
        以你的用户身份运行，可以读写你的文件、访问网络。请只在安装了你信任的原生插件后启用。
        首次启用会创建 Wine prefix（约 450 MB）。
      </Dialog.Description>
    </Dialog.Header>
    <Dialog.Footer>
      <Button
        class="cursor-pointer"
        onclick={() => {
          confirmOpen = false;
          void run(() => api.nativePlugins.setEnabled(true));
        }}>启用</Button
      >
      <Dialog.Close
        type="button"
        class={cn(buttonVariants({ variant: "outline" }), "cursor-pointer")}>取消</Dialog.Close
      >
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>

<Dialog.Root bind:open={rebuildOpen}>
  <Dialog.Content>
    <Dialog.Header>
      <Dialog.Title>重建 Wine prefix？</Dialog.Title>
      <Dialog.Description>
        将停止所有原生插件并删除 Wine prefix，插件保存在 prefix 内的数据会丢失。prefix
        会在下次加载主界面时重新创建。
      </Dialog.Description>
    </Dialog.Header>
    <Dialog.Footer>
      <Button
        variant="destructive"
        class="cursor-pointer"
        onclick={() => {
          rebuildOpen = false;
          void run(async () => {
            await api.nativePlugins.rebuildPrefix();
            prefixSize = null;
          });
        }}>重建</Button
      >
      <Dialog.Close
        type="button"
        class={cn(buttonVariants({ variant: "outline" }), "cursor-pointer")}>取消</Dialog.Close
      >
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
