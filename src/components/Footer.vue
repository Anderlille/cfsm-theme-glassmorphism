<script setup lang="ts">
import type { VersionInfo } from '@/utils/api'
import { computed, onMounted, ref } from 'vue'
import { DataTooltip } from '@/components/ui/data-tooltip'
import { getSharedApi } from '@/utils/api'

const api = getSharedApi()

const buildVersion = __BUILD_VERSION__
const buildGitHash = __BUILD_GIT_HASH__

const serverVersion = ref<VersionInfo | null>(null)

onMounted(async () => {
  try {
    serverVersion.value = await api.getVersion()
  }
  catch {
    // 静默失败
  }
})

// CFSM theme guide: show the Workers version as the link's title.
const formattedServerVersion = computed(() => serverVersion.value?.version ?? '')
</script>

<template>
  <footer class="w-full max-w-[1280px] mx-auto p-4 pb-[max(1rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))]">
    <div class="flex w-full flex-col sm:flex-row justify-between gap-2 sm:gap-4 text-xs text-muted-foreground">
      <div class="flex gap-1 items-center">
        Powered by
        <a
          href="https://github.com/huilang-me/CF-Server-Monitor/" target="_blank" rel="noopener noreferrer"
          class="transition-opacity hover:opacity-80"
          :title="formattedServerVersion ? `CF-Server-Monitor ${formattedServerVersion}` : 'CF-Server-Monitor'"
        >
          <span class="font-medium text-foreground">CF-Server-Monitor</span>
        </a>
      </div>
      <div class="flex flex-wrap gap-1 items-center justify-end text-right">
        Theme
        <DataTooltip
          as="span"
          placement="top"
          :content="`v${buildVersion}\n${buildGitHash}`"
        >
          <span class="font-medium text-foreground">Glassmorphism</span>
        </DataTooltip>
        ported from
        <a
          href="https://github.com/sanrokamlan-prog/komari-theme-Glassmorphism" target="_blank" rel="noopener noreferrer"
          class="transition-opacity hover:opacity-80"
        >
          <span class="font-medium text-foreground">Komari Glassmorphism</span>
        </a>
      </div>
    </div>
  </footer>
</template>
