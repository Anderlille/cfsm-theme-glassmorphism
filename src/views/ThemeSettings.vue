<script setup lang="ts">
import type { LocalizedText, ThemeSettingItem } from '@/constants/themeSettingsSchema'
import { Icon } from '@iconify/vue'
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { Button } from '@/components/ui/button'
import { CardX } from '@/components/ui/card-x'
import { THEME_SETTING_DEFAULTS, THEME_SETTINGS_SCHEMA } from '@/constants/themeSettingsSchema'
import { locale, t } from '@/i18n'
import { clearBrowserOverrides, readBrowserOverrides, writeBrowserOverrides } from '@/services/theme-overrides.service'
import { loadBackendThemeOptions, saveBackendThemeOptions, ThemeSettingsError } from '@/services/theme-settings.service'
import { useAppStore } from '@/stores/app'
import { PROBE_TARGETS, probeName } from '@/utils/cfsm'
import { parsePingTaskIds } from '@/utils/threeNetSettings'

defineOptions({ name: 'ThemeSettingsView' })

const appStore = useAppStore()
const router = useRouter()

const textLang = computed<keyof LocalizedText>(() => locale.value === 'en-US' ? 'en' : 'zh-CN')
function text(value?: LocalizedText): string {
  return value ? (value[textLang.value] || value['zh-CN'] || '') : ''
}

interface Section {
  title: string
  items: ThemeSettingItem[]
}

const sections = computed<Section[]>(() => {
  const result: Section[] = []
  for (const item of THEME_SETTINGS_SCHEMA) {
    if (item.type === 'title') {
      result.push({ title: text(item.name), items: [] })
      continue
    }
    if (!result.length)
      result.push({ title: '', items: [] })
    result.at(-1)!.items.push(item)
  }
  return result
})

const settingKeys = THEME_SETTINGS_SCHEMA.filter(item => item.key && item.type !== 'title').map(item => item.key as string)
const schemaByKey = new Map(THEME_SETTINGS_SCHEMA.filter(item => item.key).map(item => [item.key as string, item]))

const backend = ref<Record<string, unknown>>({})
// eslint-disable-next-line ts/no-explicit-any -- values are form-bound and normalized on save
const draft = reactive<Record<string, any>>({})
const loading = ref(true)
const saving = ref(false)
const errorText = ref('')
const committed = ref(false)
const overrideCount = ref(Object.keys(readBrowserOverrides()).length)
const canSaveBackend = computed(() => appStore.privateFeaturesAllowed)

function cloneValue(value: unknown): unknown {
  return value !== null && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value
}

function normalizeValue(key: string, value: unknown): unknown {
  const item = schemaByKey.get(key)
  const fallback = THEME_SETTING_DEFAULTS[key]
  switch (item?.type) {
    case 'switch':
      return typeof value === 'boolean' ? value : value === 'true' ? true : value === 'false' ? false : Boolean(fallback)
    case 'number': {
      const n = typeof value === 'number' ? value : Number(value)
      return Number.isFinite(n) && value !== '' ? n : fallback
    }
    case 'pingtasks':
      return JSON.stringify(parsePingTaskIds(value ?? fallback))
    default:
      return value === undefined || value === null ? fallback : String(value)
  }
}

function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function effectiveBackendValue(key: string): unknown {
  return normalizeValue(key, Object.hasOwn(backend.value, key) ? backend.value[key] : THEME_SETTING_DEFAULTS[key])
}

function fillDraft(source: Record<string, unknown>): void {
  for (const key of settingKeys)
    draft[key] = normalizeValue(key, Object.hasOwn(source, key) ? source[key] : THEME_SETTING_DEFAULTS[key])
}

const dirtyFromBackend = computed(() => settingKeys.filter(key => !sameValue(normalizeValue(key, draft[key]), effectiveBackendValue(key))))

// ===== Live preview: feed the draft into the store the whole UI reads from =====

function applyToStore(settings: Record<string, unknown>): void {
  if (!appStore.publicSettings)
    return
  appStore.publicSettings = { ...appStore.publicSettings, theme_settings: cloneValue(settings) as Record<string, unknown> }
}

function currentEffectiveSettings(): Record<string, unknown> {
  return { ...backend.value, ...readBrowserOverrides() }
}

watch(draft, () => {
  if (!loading.value)
    applyToStore({ ...backend.value, ...draft })
}, { deep: true })

onMounted(async () => {
  try {
    backend.value = await loadBackendThemeOptions()
  }
  catch (error) {
    console.error('[ThemeSettings] Failed to load theme options:', error)
    backend.value = { ...(appStore.publicSettings?.theme_settings ?? {}) }
    errorText.value = t('cfsm.loadFailed')
  }
  fillDraft(currentEffectiveSettings())
  loading.value = false
})

onBeforeUnmount(() => {
  // Leaving without saving: drop the preview and restore the stored settings.
  if (!committed.value || dirtyFromBackend.value.length)
    applyToStore(currentEffectiveSettings())
})

// ===== Actions =====

function buildBackendPayload(): Record<string, unknown> {
  const payload: Record<string, unknown> = { ...backend.value }
  for (const key of settingKeys) {
    const value = normalizeValue(key, draft[key])
    if (Object.hasOwn(backend.value, key) || !sameValue(value, normalizeValue(key, THEME_SETTING_DEFAULTS[key])))
      payload[key] = value
  }
  return payload
}

async function saveToBackend(): Promise<void> {
  if (saving.value || !canSaveBackend.value)
    return
  saving.value = true
  errorText.value = ''
  try {
    const payload = buildBackendPayload()
    clearBrowserOverrides()
    overrideCount.value = 0
    const settings = await saveBackendThemeOptions(payload)
    backend.value = { ...payload }
    appStore.publicSettings = settings
    committed.value = true
    window.$message?.success(t('cfsm.saved'))
  }
  catch (error) {
    errorText.value = error instanceof ThemeSettingsError ? error.message : t('cfsm.saveFailed')
    window.$message?.error(errorText.value)
  }
  finally {
    saving.value = false
  }
}

function saveToBrowser(): void {
  const overrides: Record<string, unknown> = {}
  for (const key of dirtyFromBackend.value)
    overrides[key] = normalizeValue(key, draft[key])
  writeBrowserOverrides(overrides)
  overrideCount.value = Object.keys(overrides).length
  committed.value = true
  applyToStore(currentEffectiveSettings())
  window.$message?.success(t('cfsm.savedBrowser'))
}

function clearBrowser(): void {
  clearBrowserOverrides()
  overrideCount.value = 0
  fillDraft(backend.value)
  committed.value = true
  window.$message?.info(t('cfsm.cleared'))
}

function resetDefaults(): void {
  fillDraft({})
}

function discardChanges(): void {
  fillDraft(currentEffectiveSettings())
}

// ===== Field helpers =====

function selectOptions(item: ThemeSettingItem): string[] {
  return (item.options ?? '').split(',').map(option => option.trim()).filter(Boolean)
}

function toggleSwitch(key: string): void {
  draft[key] = !draft[key]
}

function selectedPingTasks(key: string): number[] {
  return parsePingTaskIds(draft[key])
}

function togglePingTask(key: string, id: number): void {
  const current = selectedPingTasks(key)
  const next = current.includes(id) ? current.filter(value => value !== id) : [...current, id]
  draft[key] = JSON.stringify(next.slice(0, 3))
}

function isModified(key: string): boolean {
  return !sameValue(normalizeValue(key, draft[key]), effectiveBackendValue(key))
}
</script>

<template>
  <div class="theme-settings mx-auto flex max-w-[960px] flex-col gap-4 px-4 pb-28 pt-2">
    <div class="flex flex-wrap items-center gap-2">
      <Button variant="ghost" size="icon-sm" class="bg-background/50" :aria-label="t('cfsm.back')" @click="router.push('/')">
        <Icon icon="tabler:arrow-left" />
      </Button>
      <div class="min-w-0 flex-1">
        <h1 class="m-0 text-lg font-semibold">
          {{ t('cfsm.settingsTitle') }}
        </h1>
        <p class="m-0 text-xs text-muted-foreground">
          {{ t('cfsm.settingsHint') }}
        </p>
      </div>
    </div>

    <div
      v-if="!canSaveBackend"
      class="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm backdrop-blur-xs"
    >
      <Icon icon="tabler:lock" class="shrink-0" />
      <span class="min-w-0 flex-1">{{ t('cfsm.loginRequired') }}</span>
      <Button as="a" href="/admin#/admin" size="sm" variant="outline">
        {{ t('cfsm.goLogin') }}
      </Button>
    </div>

    <div v-if="errorText" class="rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive">
      {{ errorText }}
    </div>

    <div v-if="loading" class="py-16 text-center text-sm text-muted-foreground">
      <Icon icon="tabler:loader-2" class="mr-1 inline animate-spin" />
      {{ t('home.loading') }}
    </div>

    <template v-else>
      <CardX
        v-for="section in sections"
        :key="section.title"
        :title="section.title"
        class="bg-card/70 backdrop-blur-md"
        segmented
      >
        <div class="flex flex-col divide-y divide-border/60">
          <div
            v-for="item in section.items"
            :key="item.key"
            class="grid gap-2 py-3 first:pt-0 last:pb-0 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)] sm:items-start sm:gap-4"
          >
            <div class="min-w-0">
              <div class="flex items-center gap-1.5 text-sm font-medium">
                {{ text(item.name) }}
                <span v-if="item.key && isModified(item.key)" class="size-1.5 rounded-full bg-primary" :title="t('cfsm.unsaved')" />
              </div>
              <p v-if="item.help" class="m-0 mt-0.5 text-xs leading-relaxed text-muted-foreground">
                {{ text(item.help) }}
              </p>
            </div>

            <div v-if="item.key" class="min-w-0">
              <button
                v-if="item.type === 'switch'"
                type="button"
                role="switch"
                :aria-checked="Boolean(draft[item.key])"
                :aria-label="text(item.name)"
                class="relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border border-border transition-colors"
                :class="draft[item.key] ? 'bg-primary' : 'bg-muted'"
                @click="toggleSwitch(item.key)"
              >
                <span
                  class="inline-block size-4.5 rounded-full bg-background shadow transition-transform"
                  :class="draft[item.key] ? 'translate-x-5.5' : 'translate-x-0.5'"
                />
              </button>

              <select
                v-else-if="item.type === 'select'"
                v-model="draft[item.key]"
                :aria-label="text(item.name)"
                class="h-9 w-full rounded-md border border-input bg-background/60 px-3 text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 dark:bg-input/30"
              >
                <option v-for="option in selectOptions(item)" :key="option" :value="option">
                  {{ option }}
                </option>
              </select>

              <input
                v-else-if="item.type === 'number'"
                v-model.number="draft[item.key]"
                type="number"
                :aria-label="text(item.name)"
                class="h-9 w-full rounded-md border border-input bg-background/60 px-3 text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 dark:bg-input/30"
              >

              <input
                v-else-if="item.type === 'string'"
                v-model="draft[item.key]"
                type="text"
                :aria-label="text(item.name)"
                class="h-9 w-full rounded-md border border-input bg-background/60 px-3 text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 dark:bg-input/30"
              >

              <textarea
                v-else-if="item.type === 'richtext'"
                v-model="draft[item.key]"
                rows="4"
                spellcheck="false"
                :aria-label="text(item.name)"
                class="w-full rounded-md border border-input bg-background/60 px-3 py-2 font-mono text-xs leading-relaxed outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 dark:bg-input/30"
              />

              <div v-else-if="item.type === 'pingtasks'" class="flex flex-wrap gap-2">
                <label
                  v-for="target in PROBE_TARGETS"
                  :key="target.id"
                  class="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-border bg-background/50 px-2.5 py-1 text-xs"
                  :class="selectedPingTasks(item.key).includes(target.id) && 'border-primary/60 bg-primary/10'"
                >
                  <input
                    type="checkbox"
                    class="accent-[var(--primary)]"
                    :checked="selectedPingTasks(item.key).includes(target.id)"
                    :disabled="!selectedPingTasks(item.key).includes(target.id) && selectedPingTasks(item.key).length >= 3"
                    @change="togglePingTask(item.key, target.id)"
                  >
                  {{ target.id }} · {{ probeName(target) }}
                </label>
              </div>
            </div>
          </div>
        </div>
      </CardX>
    </template>

    <div class="fixed inset-x-0 bottom-0 z-20 border-t border-border/50 bg-background/70 pb-[env(safe-area-inset-bottom)] backdrop-blur-lg">
      <div class="mx-auto flex max-w-[960px] flex-wrap items-center gap-2 px-4 py-3">
        <span class="mr-auto text-xs text-muted-foreground">
          {{ t('cfsm.pending', { n: dirtyFromBackend.length }) }}
          <template v-if="overrideCount"> · {{ t('cfsm.browserOverrides', { n: overrideCount }) }}</template>
        </span>
        <Button size="sm" variant="ghost" :disabled="loading" @click="resetDefaults">
          <Icon icon="tabler:restore" />
          {{ t('cfsm.resetDefaults') }}
        </Button>
        <Button size="sm" variant="ghost" :disabled="loading" @click="discardChanges">
          <Icon icon="tabler:arrow-back-up" />
          {{ t('cfsm.discard') }}
        </Button>
        <Button v-if="overrideCount" size="sm" variant="outline" :disabled="loading" @click="clearBrowser">
          <Icon icon="tabler:eraser" />
          {{ t('cfsm.clearBrowser') }}
        </Button>
        <Button size="sm" variant="outline" :disabled="loading" @click="saveToBrowser">
          <Icon icon="tabler:device-desktop" />
          {{ t('cfsm.saveBrowser') }}
        </Button>
        <Button size="sm" :disabled="loading || saving || !canSaveBackend" @click="saveToBackend">
          <Icon :icon="saving ? 'tabler:loader-2' : 'tabler:cloud-upload'" :class="saving && 'animate-spin'" />
          {{ t('cfsm.saveBackend') }}
        </Button>
      </div>
    </div>
  </div>
</template>
