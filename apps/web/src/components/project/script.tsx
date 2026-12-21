'use client'

import type { SceneDraft } from '@cutroom/shared/ai'
import {
  countWords,
  formatTimecode,
  splitByParagraphs,
  splitBySentences,
  totalDuration,
  WORDS_PER_SECOND,
} from '@cutroom/shared/timing'
import {
  ACCENTS,
  type Accent,
  MOTIONS,
  type Motion,
  normalizeTransition,
  TRANSITIONS,
  type Transition,
  thumbnailOf,
} from '@cutroom/shared/types'
import { useQueryClient } from '@tanstack/react-query'
import { ArrowRight, ChevronDown, Plus, Scissors, Sparkles, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Button, Dialog, Field, Menu, Panel, Select, Spinner, Textarea, useConfirm } from '@/components/ui'
import { api, errorText } from '@/lib/api'
import { cn } from '@/lib/cn'
import { writeDraft } from '@/lib/draft'
import type { CharacterDTO, ProjectFull, SceneDTO } from '@/lib/dto'
import { formatLength } from '@/lib/format'
import { keys, useProjectAction, useSaver, useStatus } from '@/lib/hooks'
import { applyChange, type ListChange, streamAnswer } from '@/lib/stream'
import { SyncedInput, SyncedTextarea } from './fields'
import { ScenePromptsPanel } from './scene-prompts'
import { ScriptDoctor } from './script-doctor'
import { runningTask, StillRunning } from './still-running'
import type { StepProps } from './workspace'

export const MOTION_LABEL: Record<Motion, string> = {
  'zoom-in': 'Slow zoom in',
  'zoom-out': 'Slow zoom out',
  'pan-left': 'Pan left',
  'pan-right': 'Pan right',
  none: 'Still',
}

export const TRANSITION_LABEL: Record<Transition, string> = {
  cut: 'Cut',
  crossfade: 'Crossfade',
  'fade-black': 'Dip to black',
  whip: 'Whip',
}

export const ACCENT_LABEL: Record<Accent, string> = {
  none: 'None',
  zoom: 'Zoom-cut',
  shake: 'Shake',
}

export function ScriptStep({ data, selectedSceneId, selectScene, goTo }: StepProps) {
  const { project, scenes } = data
  const { saver } = useSaver(project.id)
  const action = useProjectAction(project.id)
  const { data: status } = useStatus()
  const { confirm, element } = useConfirm()
  const [writing, setWriting] = useState(false)
  const [busy, setBusy] = useState<'split' | 'write' | null>(null)
  const client = useQueryClient()
  /** The script as Gemini writes it, in place of the editor until it's saved, and the storyboard so far. */
  const [live, setLive] = useState<{
    script: string
    parts: { done: number; started: number } | null
    scenes: SceneDraft[]
  } | null>(null)
  /** The scenes Gemini is writing for Split with AI, shown instead of the old ones until saved. */
  const [splitting, setSplitting] = useState<SceneDraft[] | null>(null)
  const liveBox = useRef<HTMLTextAreaElement>(null)
  // The newest words in view as they arrive, unless you scrolled up to read.
  useEffect(() => {
    const box = liveBox.current
    if (box && box.scrollHeight - box.scrollTop - box.clientHeight < 160) box.scrollTop = box.scrollHeight
  })
  const words = countWords(live ? live.script : project.script)
  // Gemini writing or splitting this script for a request this page didn't make (it was closed
  // and opened again, or Ideas queued it): its buttons wait until the result is saved.
  const elsewhere = busy === null ? runningTask(data, ['draft', 'script', 'scenes', 'autopilot']) : null
  const rewriting = elsewhere !== null && elsewhere.kind !== 'scenes'
  const aiReady = status?.gemini.configured !== false
  const [method, setMethod] = useSplitMethod()
  // Without a Gemini key, AI splitting isn't on offer: fall back to your own paragraphs.
  const how: SplitMethod = method === 'ai' && !aiReady ? 'paragraph' : method

  const confirmReplace = async () =>
    scenes.length === 0 ||
    confirm({
      title: 'Replace your scenes?',
      body: `Splitting again replaces all ${scenes.length} scenes${scenes.some((s) => s.imageUrl) ? ' and removes their uploaded images' : ''}.`,
      action: 'Replace scenes',
      danger: true,
    })

  const split = async () => {
    if (!(await confirmReplace())) return
    await splitNow()
  }

  /**
   * `script`: the one just written, when this render still holds the previous one. `by`: the way
   * to split, the menu's choice unless said otherwise.
   */
  const splitNow = async (script = project.script, by: SplitMethod = how) => {
    setBusy('split')
    const full =
      by === 'ai'
        ? await splitLive()
        : await action(
            `/api/projects/${project.id}/scenes`,
            {
              drafts: by === 'paragraph' ? splitByParagraphs(script) : splitBySentences(script, project.pace),
            },
            undefined,
          )
    setBusy(null)
    if (!full) return
    // A long script that ran out of time goes on in the background: the scenes show once it's done.
    if ('continuing' in full && full.continuing) {
      toast.info('This long script needs more time: Gemini goes on splitting it in the background.', {
        description: 'The scenes show here once they’re done. You can close this page meanwhile.',
      })
    } else {
      toast.success(`Split into ${full.scenes.length} scenes`)
    }
  }

  /**
   * Gemini splits the script into scenes as you watch: each scene shows as soon as it's written, in
   * script order, and they replace the old scenes once all are saved.
   */
  const splitLive = async (): Promise<(ProjectFull & { continuing?: boolean }) | null> => {
    setSplitting([])
    try {
      await saver.flushAll()
      const full = await streamAnswer<ProjectFull & { continuing?: boolean }, ListChange<SceneDraft>>(
        `/api/projects/${project.id}/ai/scenes`,
        {},
        {
          partial: (change) => setSplitting((now) => applyChange(now ?? [], change)),
          restart: () => setSplitting([]),
        },
        'The connection broke before the scenes were saved. Reload the page to see them.',
      )
      // A check on the project still under way would bring back the scenes from before.
      await client.cancelQueries({ queryKey: keys.project(project.id) })
      client.setQueryData(keys.project(project.id), full)
      void client.invalidateQueries({ queryKey: keys.projects })
      return full
    } catch (error) {
      toast.error(errorText(error))
      return null
    } finally {
      setSplitting(null)
    }
  }

  /**
   * Gemini writes the script here as you watch, and storyboards each part as soon as it's written,
   * always with AI: only the AI split writes each scene's picture description and image prompt.
   */
  const writeLive = async (notes: string) => {
    setBusy('write')
    setWriting(false)
    setLive({ script: '', parts: null, scenes: [] })
    try {
      await saver.flushAll()
      const {
        project: full,
        storyboardError,
        continuing,
      } = await writeDraft(project.id, notes, (event) => {
        if (event.type === 'text') setLive((now) => now && { ...now, script: now.script + event.add })
        else if (event.type === 'restart') setLive({ script: '', parts: null, scenes: [] })
        else if (event.type === 'part')
          setLive((now) => now && { ...now, parts: { done: event.done, started: event.started } })
        else if (event.type === 'scenes')
          setLive((now) => now && { ...now, scenes: applyChange(now.scenes, event) })
      })
      // A check on the project still under way would bring back the script from before.
      await client.cancelQueries({ queryKey: keys.project(project.id) })
      client.setQueryData(keys.project(project.id), full)
      void client.invalidateQueries({ queryKey: keys.projects })
      if (continuing) {
        // The scenes ran out of time: they go on in the background, from the parts already done.
        toast.info(
          'Script written. The scenes need more time: Gemini goes on splitting them in the background.',
          {
            description: 'The scenes show here once they’re done. You can close this page meanwhile.',
          },
        )
      } else if (storyboardError) {
        toast.error(`Script written, but splitting it into scenes failed: ${storyboardError}`, {
          description: 'Press “Split into scenes” to try again.',
        })
      } else {
        toast.success(`Script written and split into ${full.scenes.length} scenes`)
      }
    } catch (error) {
      toast.error(errorText(error))
    } finally {
      setLive(null)
      setBusy(null)
    }
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
        <Panel
          className="xl:sticky xl:top-4"
          title="Script"
          description="Paste the narration exactly as it will be spoken, or let Gemini draft it from your brief."
          actions={
            <Button
              variant="plain"
              size="sm"
              icon={<Sparkles className="size-3.5" />}
              busy={busy === 'write'}
              disabled={busy !== null || elsewhere !== null}
              onClick={() => setWriting(true)}
            >
              Write with AI
            </Button>
          }
        >
          <div className="px-5 py-4">
            {live ? (
              <Textarea
                ref={liveBox}
                readOnly
                aria-label="Script, as Gemini writes it"
                value={live.script}
                placeholder="Gemini is starting to write…"
                className="min-h-[46vh] text-[15px] leading-[1.7] xl:min-h-[52vh]"
              />
            ) : rewriting ? (
              // Replaced when Gemini is done, so edits made now would be lost.
              <Textarea
                readOnly
                aria-label="Script, being rewritten by Gemini"
                value={project.script}
                placeholder="Gemini is writing your script…"
                className="min-h-[46vh] text-[15px] leading-[1.7] text-ink-2 xl:min-h-[52vh]"
              />
            ) : (
              <SyncedTextarea
                aria-label="Script"
                value={project.script}
                onValue={(script) => saver.project({ script })}
                placeholder="Paste your script here."
                className="min-h-[46vh] text-[15px] leading-[1.7] xl:min-h-[52vh]"
              />
            )}
            <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-3">
              <span className="tc text-[13px] text-ink-2">
                {words.toLocaleString()} words · about {formatLength(words / WORDS_PER_SECOND)} spoken
              </span>
              <div className="ml-auto flex flex-wrap items-center gap-2">
                <Select
                  aria-label="How to split the script into scenes"
                  value={how}
                  onChange={(e) => setMethod(e.target.value as SplitMethod)}
                  className="h-[38px] w-auto"
                >
                  <option value="paragraph">One scene per paragraph</option>
                  <option value="sentence">Group sentences</option>
                  {aiReady && <option value="ai">With AI (adds picture prompts)</option>}
                </Select>
                <Button
                  variant={scenes.length ? 'plain' : 'go'}
                  busy={busy === 'split'}
                  disabled={!project.script.trim() || busy === 'write' || elsewhere !== null}
                  onClick={split}
                  icon={<Scissors className="size-4" />}
                >
                  {scenes.length ? 'Split again' : 'Split into scenes'}
                </Button>
              </div>
            </div>
            <p className="mt-2 text-[12.5px] leading-snug text-ink-3">
              {how === 'paragraph'
                ? 'You decide the cuts: put a blank line wherever a new picture should start. Write each scene’s picture description yourself, or leave it and the narration is used.'
                : how === 'sentence'
                  ? `A new picture about every ${project.pace} seconds: long sentences are cut at their pauses, and short punchlines get a quick picture of their own.`
                  : `Gemini picks the cuts, about every ${project.pace} seconds but quicker on jokes and fast moments, and writes a picture description and image prompt for every scene. You can edit all of it.`}
            </p>
            <StillRunning task={elsewhere} className="mt-3" />
            {busy === 'split' && !splitting && (
              <p className="mt-3 text-[13px] text-ink-2">Splitting your script into scenes…</p>
            )}
            {live && (
              <p className="mt-3 text-[13px] text-ink-2" aria-live="polite">
                {live.parts
                  ? `Gemini is writing, and storyboarding as it goes: ${live.parts.done} of ${live.parts.started} ${live.parts.started === 1 ? 'part' : 'parts'} done.`
                  : 'Gemini is writing your script. Its storyboard starts as soon as the first part is written.'}
              </p>
            )}
          </div>
        </Panel>

        {splitting || live ? (
          <LiveScenes
            scenes={splitting ?? live?.scenes ?? []}
            note={
              splitting
                ? 'Gemini is splitting the script: each scene shows as soon as it’s written. Your current scenes stay until these are saved.'
                : 'Gemini storyboards the script as it writes it: each scene shows as soon as it’s written.'
            }
          />
        ) : (
          <ScenesPanel data={data} selectedSceneId={selectedSceneId} selectScene={selectScene} goTo={goTo} />
        )}
      </div>
      {/* Outside the grid, so the sticky script panel never slides over them. */}
      <ScriptDoctor data={data} />
      <ScenePromptsPanel data={data} timed={Boolean(project.transcript?.words.length)} />

      <WriteDialog
        open={writing}
        onOpenChange={setWriting}
        data={data}
        busy={busy === 'write'}
        onWrite={async (notes) => {
          if (
            project.script.trim() &&
            !(await confirm({
              title: 'Replace your script?',
              body: `Gemini writes a new script from your brief. Your current script${scenes.length ? ' and its scenes are' : ' is'} replaced.`,
              action: 'Replace script',
              danger: true,
            }))
          ) {
            return
          }
          await writeLive(notes)
        }}
      />
      {element}
    </div>
  )
}

function WriteDialog({
  open,
  onOpenChange,
  data,
  busy,
  onWrite,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  data: ProjectFull
  busy: boolean
  onWrite: (notes: string) => void
}) {
  const [notes, setNotes] = useState(data.project.notes)
  const { project } = data
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Write the script with Gemini"
      description={
        project.topic.trim()
          ? `About ${project.targetMinutes < 1 ? `${Math.round(project.targetMinutes * 60)} seconds` : `${project.targetMinutes} minutes`} on: ${project.topic}`
          : 'Add a topic on the Brief step first.'
      }
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="go" busy={busy} disabled={!project.topic.trim()} onClick={() => onWrite(notes)}>
            Write script
          </Button>
        </>
      }
    >
      <Field
        label="Anything else Gemini should know?"
        hint="Facts to include, a hook idea, a call to action."
      >
        <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} className="min-h-28" />
      </Field>
    </Dialog>
  )
}

/**
 * The scenes Gemini is writing, in script order, before they're saved: read-only, numbered as
 * they'll be. The list only grows at its end (a part Gemini starts over can take a few back).
 */
function LiveScenes({ scenes, note }: { scenes: SceneDraft[]; note: string }) {
  return (
    <Panel title={scenes.length ? `${scenes.length} new scenes so far` : 'New scenes'} description={note}>
      <ol className="divide-y divide-line" aria-live="polite">
        {scenes.map((scene, i) => (
          <li key={i} className="px-5 py-4">
            <div className="flex items-center gap-3">
              <span className="tc grid h-6 min-w-6 place-items-center rounded-[4px] bg-ink px-1 text-[12px] font-semibold text-paper">
                {i + 1}
              </span>
              <span className="text-[12.5px] text-ink-3">{MOTION_LABEL[scene.motion]}</span>
            </div>
            <p className="mt-3 text-[14.5px] leading-relaxed">{scene.narration}</p>
            {scene.visual && <p className="mt-2 text-[13px] text-ink-2">Picture: {scene.visual}</p>}
          </li>
        ))}
      </ol>
      <p className="flex items-center gap-2 border-t border-line px-5 py-3 text-[13px] text-ink-2 first:border-t-0">
        <Spinner className="text-ink-3" />
        {scenes.length ? 'More on the way…' : 'The first scenes show here in a few seconds.'}
      </p>
    </Panel>
  )
}

function ScenesPanel({ data, selectedSceneId, selectScene, goTo }: StepProps) {
  const { project, scenes } = data
  const action = useProjectAction(project.id)
  const duration = totalDuration(scenes)

  if (scenes.length === 0) {
    return (
      <Panel title="Scenes">
        <div className="px-6 py-14 text-center">
          <p className="mx-auto max-w-[46ch] text-[14px] leading-relaxed text-ink-2">
            Scenes appear here once the script is split. Each one gets its narration, a timestamp, a
            description of the picture and a ready-to-copy image prompt.
          </p>
          <Button
            variant="plain"
            size="sm"
            className="mt-4"
            onClick={() => void action(`/api/projects/${project.id}/scenes`, { afterIndex: null }, undefined)}
            icon={<Plus className="size-3.5" />}
          >
            Add a scene by hand
          </Button>
        </div>
      </Panel>
    )
  }

  return (
    <Panel
      title={`${scenes.length} scenes`}
      description={`${formatLength(duration)} in total. Timing is estimated until you match the scenes to the voice-over.`}
      actions={
        <Button
          variant="plain"
          size="sm"
          onClick={() => goTo('voiceover')}
          icon={<ArrowRight className="size-3.5" />}
        >
          Voice-over
        </Button>
      }
    >
      <ol className="divide-y divide-line">
        {scenes.map((scene) => (
          <SceneCard
            key={scene.id}
            scene={scene}
            projectId={project.id}
            characters={data.characters}
            selected={scene.id === selectedSceneId}
            onSelect={() => selectScene(scene.id)}
            onAddAfter={() => action(`/api/projects/${project.id}/scenes`, { afterIndex: scene.index })}
          />
        ))}
      </ol>
    </Panel>
  )
}

function SceneCard({
  scene,
  projectId,
  characters,
  selected,
  onSelect,
  onAddAfter,
}: {
  scene: SceneDTO
  projectId: string
  characters: CharacterDTO[]
  selected: boolean
  onSelect: () => void
  onAddAfter: () => void
}) {
  const { saver } = useSaver(projectId)
  const client = useQueryClient()
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLLIElement>(null)
  const set = (patch: Partial<SceneDTO>, delay?: number) => saver.scene(scene.id, patch, delay)

  useEffect(() => {
    if (selected) {
      setOpen(true)
      ref.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    }
  }, [selected])

  const remove = async () => {
    try {
      const full = await api.del<ProjectFull>(`/api/scenes/${scene.id}`)
      client.setQueryData(keys.project(projectId), full)
    } catch (error) {
      toast.error(errorText(error))
    }
  }

  return (
    <li
      ref={ref}
      className={cn('px-5 py-4 transition-colors', selected && 'bg-kodak-wash/50')}
      onFocusCapture={onSelect}
    >
      <div className="flex items-center gap-3">
        <span className="tc grid h-6 min-w-6 place-items-center rounded-[4px] bg-ink px-1 text-[12px] font-semibold text-paper">
          {scene.index + 1}
        </span>
        <span className="tc text-[13px] text-ink-2">
          {formatTimecode(scene.start)} – {formatTimecode(scene.end)}
        </span>
        <span className="text-[12.5px] text-ink-3">{MOTION_LABEL[scene.motion]}</span>
        {thumbnailOf(scene) && (
          // biome-ignore lint/performance/noImgElement: user uploads
          <img src={thumbnailOf(scene)!} alt="" className="ml-auto h-7 w-12 rounded-[3px] object-cover" />
        )}
        <Menu
          trigger={
            <button
              type="button"
              aria-label={`Scene ${scene.index + 1} actions`}
              className={cn(
                'rounded-md px-1.5 py-0.5 text-ink-3 hover:bg-sunk hover:text-ink',
                !thumbnailOf(scene) && 'ml-auto',
              )}
            >
              •••
            </button>
          }
          items={[
            { label: 'Add scene after', onSelect: onAddAfter, icon: <Plus className="size-3.5" /> },
            'divider',
            { label: 'Delete scene', onSelect: remove, danger: true, icon: <Trash2 className="size-3.5" /> },
          ]}
        />
      </div>
      <SyncedTextarea
        aria-label={`Scene ${scene.index + 1} narration`}
        value={scene.narration}
        onValue={(narration) => set({ narration })}
        className="mt-3 min-h-0 [field-sizing:content] text-[14.5px]"
        rows={2}
      />
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="mt-2 inline-flex items-center gap-1 text-[13px] text-ink-2 hover:text-ink"
      >
        <ChevronDown className={cn('size-3.5 transition-transform', open && 'rotate-180')} aria-hidden />
        {open
          ? 'Hide picture details'
          : scene.visual
            ? `Picture: ${scene.visual.slice(0, 70)}${scene.visual.length > 70 ? '…' : ''}`
            : 'Picture details'}
      </button>
      {open && (
        <div className="mt-3 grid gap-4 sm:grid-cols-2">
          <Field label="What we see" className="sm:col-span-2">
            <SyncedTextarea
              value={scene.visual}
              onValue={(visual) => set({ visual })}
              className="min-h-16 [field-sizing:content]"
            />
          </Field>
          <Field
            label="Image prompt"
            className="sm:col-span-2"
            hint="The art style and character descriptions are added automatically on the Images step."
          >
            <SyncedTextarea
              value={scene.imagePrompt}
              onValue={(imagePrompt) => set({ imagePrompt })}
              className="min-h-16 [field-sizing:content]"
            />
          </Field>
          <Field label="Shot">
            <SyncedInput value={scene.shot} onValue={(shot) => set({ shot })} placeholder="Medium close-up" />
          </Field>
          <Field label="Camera motion">
            <Select value={scene.motion} onChange={(e) => set({ motion: e.target.value as Motion }, 0)}>
              {MOTIONS.map((m) => (
                <option key={m} value={m}>
                  {MOTION_LABEL[m]}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Transition in" hint="How this picture replaces the previous one.">
            <Select
              value={normalizeTransition(scene.transition)}
              onChange={(e) => set({ transition: e.target.value }, 0)}
            >
              {TRANSITIONS.map((t) => (
                <option key={t} value={t}>
                  {TRANSITION_LABEL[t]}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Accent" hint="A zoom-cut to a detail, or a shake on a punchline.">
            <Select value={scene.accent} onChange={(e) => set({ accent: e.target.value as Accent }, 0)}>
              {ACCENTS.map((a) => (
                <option key={a} value={a}>
                  {ACCENT_LABEL[a]}
                </option>
              ))}
            </Select>
          </Field>
          {scene.accent !== 'none' && (
            <Field
              label="On the word"
              hint={`From the narration. Empty: ${scene.accent === 'zoom' ? 'the middle' : 'the start'} of the scene.`}
            >
              <SyncedInput
                value={scene.accentWord}
                maxLength={100}
                onValue={(accentWord) => set({ accentWord })}
              />
            </Field>
          )}
          {characters.length > 0 && (
            <Field label="Characters in the picture" className="sm:col-span-2">
              <div className="flex flex-wrap gap-1.5">
                {characters.map((c) => {
                  const name = c.name || 'Unnamed'
                  const on = scene.characters.some((n) => n.toLowerCase() === name.toLowerCase())
                  return (
                    <button
                      key={c.id}
                      type="button"
                      aria-pressed={on}
                      onClick={() =>
                        set(
                          {
                            characters: on
                              ? scene.characters.filter((n) => n.toLowerCase() !== name.toLowerCase())
                              : [...scene.characters, name],
                          },
                          0,
                        )
                      }
                      className={cn(
                        'rounded-full border px-2.5 py-1 text-[12.5px]',
                        on
                          ? 'border-ink bg-ink text-paper'
                          : 'border-line text-ink-2 hover:border-line-strong',
                      )}
                    >
                      {name}
                    </button>
                  )
                })}
              </div>
            </Field>
          )}
          <Field label="On-screen text" hint="A few words shown at the top while the scene plays.">
            <SyncedInput
              value={scene.onScreenText}
              maxLength={200}
              onValue={(onScreenText) => set({ onScreenText })}
            />
          </Field>
          <Field label="Notes" hint="For you: a sound effect or music cue. Not used in the video.">
            <SyncedInput value={scene.notes} onValue={(notes) => set({ notes })} />
          </Field>
        </div>
      )}
    </li>
  )
}

type SplitMethod = 'paragraph' | 'sentence' | 'ai'
const SPLIT_KEY = 'cutroom-split'

/** The way you last split a script, remembered in this browser. */
function useSplitMethod(): [SplitMethod, (method: SplitMethod) => void] {
  const [method, setMethod] = useState<SplitMethod>('ai')
  useEffect(() => {
    try {
      const saved = localStorage.getItem(SPLIT_KEY)
      if (saved === 'paragraph' || saved === 'sentence' || saved === 'ai') setMethod(saved)
    } catch {
      // Storage blocked: keep the default.
    }
  }, [])
  const choose = (next: SplitMethod) => {
    setMethod(next)
    try {
      localStorage.setItem(SPLIT_KEY, next)
    } catch {
      // Storage blocked: the choice lasts until the page reloads.
    }
  }
  return [method, choose]
}
