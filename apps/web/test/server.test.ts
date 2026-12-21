// Server logic against a real embedded Postgres (PGlite) and local file storage in a temp folder.
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { CommentThread } from '@cutroom/shared/google'
import { localPath, putFile } from '@cutroom/shared/storage'
import { type PostDetails, translationBasis } from '@cutroom/shared/types'
import { eq } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  DraftBatchDTO,
  ProjectFull,
  RepliesDTO,
  SecondChanceDTO,
  SentRepliesDTO,
  SlowStarterDTO,
} from '../src/lib/dto'

// Gemini's picks for layered scenes are stubbed; everything else is the real module.
const pickSceneLayers = vi.hoisted(() => vi.fn())
const summarizeComments = vi.hoisted(() => vi.fn())
const suggestPoses = vi.hoisted(() => vi.fn())
vi.mock('@cutroom/shared/ai', async (original) => {
  const actual = await original<typeof import('@cutroom/shared/ai')>()
  return {
    ...actual,
    pickSceneLayers,
    summarizeComments,
    suggestPoses,
    // Real unless a test says otherwise.
    writeScript: vi.fn(actual.writeScript),
    draftScript: vi.fn(actual.draftScript),
    splitScript: vi.fn(actual.splitScript),
    suggestEffects: vi.fn(actual.suggestEffects),
    generateIdeas: vi.fn(actual.generateIdeas),
    learnChannelStyle: vi.fn(actual.learnChannelStyle),
    writePostDetails: vi.fn(actual.writePostDetails),
    generateImage: vi.fn(actual.generateImage),
    reviewScript: vi.fn(actual.reviewScript),
    checkHook: vi.fn(actual.checkHook),
    reviewPackaging: vi.fn(actual.reviewPackaging),
    // Stubbed: each test says what Gemini writes.
    followUpIdeas: vi.fn(),
    draftReplies: vi.fn(),
    translateTitle: vi.fn(),
    translatePost: vi.fn(actual.translatePost),
  }
})
// Reading comments from YouTube is stubbed too, and so is answering them.
const videoComments = vi.hoisted(() => vi.fn())
const postComment = vi.hoisted(() => vi.fn())
const videoCommentThreads = vi.hoisted(() => vi.fn())
const threadReplyAuthors = vi.hoisted(() => vi.fn())
const replyToComment = vi.hoisted(() => vi.fn())
// Changing a title on YouTube is stubbed: each test says what YouTube has.
const retitleVideo = vi.hoisted(() => vi.fn())
vi.mock('@cutroom/shared/google', async (original) => {
  const actual = await original<typeof import('@cutroom/shared/google')>()
  // Video statistics stay real unless a test says otherwise.
  return {
    ...actual,
    videoComments,
    postComment,
    videoCommentThreads,
    threadReplyAuthors,
    replyToComment,
    retitleVideo,
    searchRecentVideos: vi.fn(),
    videoStatistics: vi.fn(actual.videoStatistics),
    channelUploads: vi.fn(actual.channelUploads),
  }
})

const temp = mkdtempSync(path.join(os.tmpdir(), 'cutroom-test-'))
process.env.PGLITE_DIR = path.join(temp, 'pglite')
process.env.STORAGE_DIR = path.join(temp, 'storage')
for (const name of [
  'DATABASE_URL',
  'BLOB_READ_WRITE_TOKEN',
  'BLOB_STORE_ID',
  'WORKER_URL',
  'GITHUB_DISPATCH_TOKEN',
  'GITHUB_REPO',
  // Set by GitHub Actions itself when these tests run in CI.
  'GITHUB_WORKFLOW_FILE',
  'GITHUB_BRANCH',
  'GITHUB_API_URL',
  'NOTIFY_DISCORD_WEBHOOK_URL',
  'NOTIFY_TELEGRAM_BOT_TOKEN',
  'NOTIFY_TELEGRAM_CHAT_ID',
  'RESEND_API_KEY',
  'NOTIFY_EMAIL_TO',
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'APP_PASSWORD',
  'CRON_SECRET',
]) {
  delete process.env[name]
}

const { db, schema } = await import('../src/server/db')
const projects = await import('../src/server/projects')
const jobs = await import('../src/server/jobs')
const connections = await import('../src/server/connections')
const series = await import('../src/server/series')
const shorts = await import('../src/server/shorts')
const analytics = await import('../src/server/analytics')
const notify = await import('../src/server/notify')
const { HttpError } = await import('../src/server/http')
const cron = await import('../src/app/api/cron/route')
const hourly = await import('../src/app/api/cron/hourly/route')
const settingsModule = await import('../src/server/settings')
const libraryRoute = await import('../src/app/api/library/characters/route')
const libraryItemRoute = await import('../src/app/api/library/characters/[id]/route')
const projectRoute = await import('../src/app/api/projects/[id]/route')
const sceneRoute = await import('../src/app/api/scenes/[id]/route')
const characterRoute = await import('../src/app/api/characters/[id]/route')
const rescheduleRoute = await import('../src/app/api/worker/jobs/[id]/reschedule/route')
const ownIdeaRoute = await import('../src/app/api/ideas/own/route')
const workerShortsRoute = await import('../src/app/api/worker/jobs/[id]/shorts/route')
const { DEFAULT_SETTINGS } = await import('@cutroom/shared/types')
const backgroundsRoute = await import('../src/app/api/library/backgrounds/route')
const backgroundRoute = await import('../src/app/api/library/backgrounds/[id]/route')
const composeRoute = await import('../src/app/api/projects/[id]/ai/compose/route')
const pictureRoute = await import('../src/app/api/picture/route')
const commentsRoute = await import('../src/app/api/performance/comments/route')
const comments = await import('../src/server/comments')
const google = await import('@cutroom/shared/google')
const ai = await import('@cutroom/shared/ai')
const drafting = await import('../src/server/drafting')
const learnStyleRoute = await import('../src/app/api/settings/learn-style/route')
const settingsRoute = await import('../src/app/api/settings/route')
const setupSuggestRoute = await import('../src/app/api/setup/suggest/route')
const channelRoute = await import('../src/app/api/channel/route')
const watermarkRoute = await import('../src/app/api/channel/watermark/route')
const suggestPosesRoute = await import('../src/app/api/library/characters/[id]/suggest-poses/route')
const effectsRoute = await import('../src/app/api/projects/[id]/ai/effects/route')
const draftRoute = await import('../src/app/api/projects/[id]/ai/draft/route')
const breakoutsModule = await import('../src/server/breakouts')
const breakoutsRoute = await import('../src/app/api/breakouts/route')
const translateRoute = await import('../src/app/api/projects/[id]/ai/translate/route')
const scenesRoute = await import('../src/app/api/projects/[id]/ai/scenes/route')
const monetizationRoute = await import('../src/app/api/channel/monetization/route')
const scriptEditRoute = await import('../src/app/api/projects/[id]/script-edit/route')
const reviewRoute = await import('../src/app/api/projects/[id]/ai/review/route')
const hookRoute = await import('../src/app/api/projects/[id]/ai/hook/route')
const packagingRoute = await import('../src/app/api/projects/[id]/ai/packaging/route')
const workerCheck = await import('../src/server/worker-check')
const hits = await import('../src/server/hits')
const hitsRoute = await import('../src/app/api/hits/route')
const hitIdeasRoute = await import('../src/app/api/hits/[id]/ideas/route')
const ideasRoute = await import('../src/app/api/ideas/route')
const repliesRoute = await import('../src/app/api/replies/route')
const replyRoute = await import('../src/app/api/replies/[id]/route')
const draftRepliesRoute = await import('../src/app/api/replies/draft/route')
const sendRepliesRoute = await import('../src/app/api/replies/send/route')
const slowStartersRoute = await import('../src/app/api/second-chance/route')
const secondChanceRoute = await import('../src/app/api/projects/[id]/second-chance/route')
const videoRoute = await import('../src/app/api/projects/[id]/video/route')
const crossPostsRoute = await import('../src/app/api/projects/[id]/cross-posts/route')
const tasks = await import('../src/server/tasks')
const taskRunner = await import('../src/server/task-runner')
const runTasksRoute = await import('../src/app/api/tasks/run/route')
const draftsRoute = await import('../src/app/api/ideas/drafts/route')
const stopDraftsRoute = await import('../src/app/api/ideas/drafts/stop/route')
const postRoute = await import('../src/app/api/projects/[id]/ai/post/route')
const picturesRoute = await import('../src/app/api/projects/[id]/ai/pictures/route')
const stopPicturesRoute = await import('../src/app/api/projects/[id]/ai/pictures/stop/route')
const sceneImageRoute = await import('../src/app/api/scenes/[id]/image/route')
const aiCalls = await import('../src/server/ai-calls')
const aiSpeedRoute = await import('../src/app/api/ai-speed/route')

// Work the task runner starts after a response waits here until a test runs it, so nothing runs
// in the background (Vercel's after() needs a real request).
const later: (() => Promise<unknown>)[] = []
taskRunner.runner.later = (work) => {
  later.push(work)
}

const stored = (key: string) => existsSync(localPath(key))
const keyOfUrl = (url: string) => url.replace('/api/files/', '')

async function newProject(format: 'landscape' | 'portrait' = 'landscape') {
  return projects.createProject({ title: 'Test video', topic: 'Octopuses', format })
}

async function jobRow(id: string) {
  const database = await db()
  const [row] = await database.select().from(schema.jobs).where(eq(schema.jobs.id, id))
  return row
}

beforeAll(async () => {
  await db()
})

afterAll(() => {
  rmSync(temp, { recursive: true, force: true })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('job lease', () => {
  it('lets one worker hold a job, refuses the other, and frees it when the holder goes quiet', async () => {
    const projectId = await newProject()
    const job = await jobs.startJob(projectId, 'publish')
    expect(await jobs.claimJob(job.id, 'worker-a')).toBe('granted')
    expect(await jobs.claimJob(job.id, 'worker-b')).toBe('held')
    expect(await jobs.claimJob(job.id, 'worker-a')).toBe('granted')

    // Reports from a worker that does not hold the job are refused.
    await expect(
      jobs.applyEvent(job.id, { type: 'step', key: 'render', status: 'running' }, 'worker-b'),
    ).rejects.toMatchObject({ status: 409 })
    await jobs.applyEvent(job.id, { type: 'step', key: 'render', status: 'running' }, 'worker-a')
    expect((await jobRow(job.id)).status).toBe('running')

    // worker-a goes quiet for longer than the stall limit: worker-b may take over.
    const database = await db()
    await database
      .update(schema.jobs)
      .set({ heartbeatAt: new Date(Date.now() - 10 * 60_000) })
      .where(eq(schema.jobs.id, job.id))
    expect(await jobs.claimJob(job.id, 'worker-b')).toBe('granted')
    await expect(
      jobs.applyEvent(job.id, { type: 'step', key: 'render', status: 'done' }, 'worker-a'),
    ).rejects.toBeInstanceOf(HttpError)
  })

  it('releases the job when it waits for approval, and an approved job can be claimed again', async () => {
    const projectId = await newProject()
    const database = await db()
    const job = await jobs.startJob(projectId, 'publish')
    await jobs.claimJob(job.id, 'worker-a')
    await jobs.applyEvent(job.id, { type: 'waiting', key: 'approve', detail: 'Check it' }, 'worker-a')
    const waiting = await jobRow(job.id)
    expect(waiting.status).toBe('waiting')
    expect(waiting.runnerId).toBeNull()
    expect(await jobs.claimJob(job.id, 'worker-b')).toBe('not-runnable')

    await database
      .update(schema.projects)
      .set({ post: { ...(await projects.getProjectRow(projectId)).post, title: 'A title' } })
      .where(eq(schema.projects.id, projectId))
    await jobs.approveJob(job.id)
    expect(await jobs.claimJob(job.id, 'worker-b')).toBe('granted')
  })

  it('stops a cancelled job’s worker at its next report', async () => {
    const projectId = await newProject()
    const job = await jobs.startJob(projectId, 'publish')
    await jobs.claimJob(job.id, 'worker-a')
    await jobs.cancelJob(job.id)
    await expect(
      jobs.applyEvent(job.id, { type: 'result', patch: { warnings: [] } }, 'worker-a'),
    ).rejects.toMatchObject({ status: 409 })
    expect(await jobs.claimJob(job.id, 'worker-a')).toBe('not-runnable')
  })

  it('accepts reports from older workers that send no runner id', async () => {
    const projectId = await newProject()
    const job = await jobs.startJob(projectId, 'retime')
    await jobs.applyEvent(job.id, { type: 'step', key: 'transcribe', status: 'running' })
    expect((await jobRow(job.id)).status).toBe('running')
  })
})

describe('GitHub Actions worker', () => {
  it('says why a run could not start, and clears it once one starts', async () => {
    process.env.GITHUB_DISPATCH_TOKEN = 'token'
    process.env.GITHUB_REPO = 'me/cutroom'
    process.env.WORKER_SECRET = 'secret'
    try {
      expect(jobs.workerMode()).toBe('github')
      expect(jobs.workerConfigured()).toBe(true)
      const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
        Response.json({ message: 'Bad credentials' }, { status: 401 }),
      )
      vi.stubGlobal('fetch', fetchMock)
      const projectId = await newProject()
      const job = await jobs.startJob(projectId, 'publish')
      const [url, init] = fetchMock.mock.calls[0]
      expect(url).toBe('https://api.github.com/repos/me/cutroom/actions/workflows/worker.yml/dispatches')
      expect(JSON.parse(init?.body as string)).toEqual({ ref: 'main', inputs: { job_id: job.id } })
      expect((await jobRow(job.id)).progressDetail).toMatch(/Could not start.*HTTP 401: Bad credentials/)

      // The next check-in after the patience window dispatches again, and this time it works.
      fetchMock.mockImplementation(async () => new Response(null, { status: 204 }))
      const database = await db()
      await database
        .update(schema.jobs)
        .set({ kickedAt: new Date(Date.now() - 11 * 60_000) })
        .where(eq(schema.jobs.id, job.id))
      await jobs.watchJob(await jobRow(job.id))
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect((await jobRow(job.id)).progressDetail).toBeNull()
      // Within the patience window it does not start a second run.
      await jobs.watchJob(await jobRow(job.id))
      expect(fetchMock).toHaveBeenCalledTimes(2)
    } finally {
      delete process.env.GITHUB_DISPATCH_TOKEN
      delete process.env.GITHUB_REPO
      delete process.env.WORKER_SECRET
    }
  })

  it('clears the waiting message when the job is approved', async () => {
    const projectId = await newProject()
    const job = await jobs.startJob(projectId, 'publish')
    await jobs.claimJob(job.id, 'w')
    await jobs.applyEvent(job.id, { type: 'waiting', key: 'approve', detail: 'Check it, then approve.' }, 'w')
    expect((await jobRow(job.id)).progressDetail).toBe('Check it, then approve.')
    await projects.updateProject(projectId, {
      post: { ...(await projects.getProjectRow(projectId)).post, title: 'T' },
    })
    await jobs.approveJob(job.id)
    expect((await jobRow(job.id)).progressDetail).toBeNull()
  })
})

describe('jobs that would fight over a project', () => {
  it('refuses a voice-over while publishing, and the other way round', async () => {
    const projectId = await newProject()
    const publish = await jobs.startJob(projectId, 'publish')
    await expect(jobs.startJob(projectId, 'voice')).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('Finish & schedule'),
    })
    await jobs.cancelJob(publish.id)
    const voice = await jobs.startJob(projectId, 'voice')
    await expect(jobs.startJob(projectId, 'retime')).rejects.toMatchObject({ status: 400 })
    // Starting the same job twice returns the running one.
    expect((await jobs.startJob(projectId, 'voice')).id).toBe(voice.id)
  })
})

describe('AI voice-over results', () => {
  it('replaces the voice-over file and clears the old timing until the new one arrives', async () => {
    const projectId = await newProject()
    const old = await putFile(`projects/${projectId}/voiceover/old.mp3`, Buffer.from('old'), 'audio/mpeg')
    const fresh = await putFile(`projects/${projectId}/voiceover/new.mp3`, Buffer.from('new'), 'audio/mpeg')
    await projects.updateProject(projectId, {
      voiceoverUrl: old.url,
      voiceoverDuration: 10,
      transcript: { duration: 10, segments: [], words: [] },
    })
    const job = await jobs.startJob(projectId, 'voice')
    await jobs.claimJob(job.id, 'w')
    await jobs.applyEvent(
      job.id,
      {
        type: 'result',
        patch: { voiceover: { url: fresh.url, key: fresh.key, name: 'AI.mp3', duration: 12.5 } },
      },
      'w',
    )
    let project = await projects.getProjectRow(projectId)
    expect(project.voiceoverUrl).toBe(fresh.url)
    expect(project.voiceoverDuration).toBe(12.5)
    expect(project.transcript).toBeNull()
    expect(stored(old.key)).toBe(false)
    expect(stored(fresh.key)).toBe(true)

    const transcript = {
      duration: 12.5,
      segments: [{ start: 0, end: 1, text: 'Hi.' }],
      words: [{ text: 'Hi.', start: 0, end: 1 }],
    }
    await jobs.applyEvent(job.id, { type: 'result', patch: { transcript } }, 'w')
    await jobs.applyEvent(job.id, { type: 'done' }, 'w')
    project = await projects.getProjectRow(projectId)
    expect(project.transcript).toEqual(transcript)
    expect((await jobRow(job.id)).status).toBe('done')
  })
})

describe('YouTube channels', () => {
  it('carries over the old connection, adds more channels and keeps one default', async () => {
    const database = await db()
    await database.insert(schema.channels).values({
      id: 'migrated-youtube',
      youtubeId: null,
      title: 'Ocean Facts',
      refreshToken: 'old-token',
      isDefault: true,
    })
    // Reconnecting the carried-over channel fills in its YouTube id instead of adding a second row.
    const ocean = await connections.saveChannel({
      youtubeId: 'UC-ocean',
      title: 'Ocean Facts',
      email: 'a@b.c',
      refreshToken: 'new-token',
      scope: 'x',
    })
    expect(ocean.id).toBe('migrated-youtube')
    expect(ocean.refreshToken).toBe('new-token')

    const space = await connections.saveChannel({
      youtubeId: 'UC-space',
      title: 'Space Facts',
      email: null,
      refreshToken: 't2',
      scope: 'x',
    })
    expect(space.isDefault).toBe(false)
    expect((await connections.channelFor(null, null))?.id).toBe('migrated-youtube')
    expect((await connections.channelFor('gone', null))?.id).toBe('migrated-youtube')
    expect((await connections.channelFor(space.id, 'UC-space'))?.id).toBe(space.id)

    await connections.setDefaultChannel(space.id)
    expect((await connections.defaultChannel())?.id).toBe(space.id)
    const summary = await connections.connectionSummaries()
    expect(summary.channels.filter((c) => c.isDefault).map((c) => c.id)).toEqual([space.id])

    // Removing the default makes the remaining channel the default.
    await connections.deleteChannel(space.id)
    expect((await connections.defaultChannel())?.id).toBe('migrated-youtube')
    expect((await connections.listChannels()).filter((c) => c.isDefault)).toHaveLength(1)
  })

  it('learns the best titles per channel', async () => {
    const database = await db()
    const a = await newProject()
    const b = await newProject()
    const stats = (views: number) => ({
      views,
      likes: 0,
      comments: 0,
      watchMinutes: null,
      averageViewSeconds: null,
      averageViewPercent: null,
      subscribersGained: null,
      publishedAt: null,
      fetchedAt: new Date().toISOString(),
    })
    await database
      .update(schema.projects)
      .set({ youtubeVideoId: 'v1', stats: stats(500), title: 'Smaller hit' })
      .where(eq(schema.projects.id, a))
    await database
      .update(schema.projects)
      .set({ youtubeVideoId: 'v2', stats: stats(9000), title: 'Big hit', channelId: 'migrated-youtube' })
      .where(eq(schema.projects.id, b))
    const top = await analytics.topTitles(null, null)
    expect(top.map((t) => t.title)).toEqual(['Big hit', 'Smaller hit'])
  })

  it('never posts a video to another channel while its own is disconnected', async () => {
    const other = await connections.saveChannel({
      youtubeId: 'UC-other',
      title: 'Other Channel',
      email: null,
      refreshToken: 't3',
      scope: 'x',
    })
    const projectId = await newProject()
    const database = await db()
    await database
      .update(schema.projects)
      .set({ channelId: other.id, channelYoutubeId: 'UC-other' })
      .where(eq(schema.projects.id, projectId))

    await connections.deleteChannel(other.id)
    let project = await projects.getProjectRow(projectId)
    expect(project.channelId).toBeNull()
    expect(project.channelYoutubeId).toBe('UC-other')
    // Not the default channel: nothing until it is back.
    expect(await connections.channelFor(project.channelId, project.channelYoutubeId)).toBeNull()

    // Connecting it again (a new row) is found through its YouTube id.
    const again = await connections.saveChannel({
      youtubeId: 'UC-other',
      title: 'Other Channel',
      email: null,
      refreshToken: 't4',
      scope: 'x',
    })
    project = await projects.getProjectRow(projectId)
    expect((await connections.channelFor(project.channelId, project.channelYoutubeId))?.id).toBe(again.id)
    await connections.deleteChannel(again.id)
  })
})

describe('series', () => {
  it('copies the setup and files, starts episodes from it, and survives its source', async () => {
    const source = await newProject('portrait')
    const music = await putFile(`projects/${source}/music/song.mp3`, Buffer.from('m'), 'audio/mpeg')
    const avatar = await putFile(`projects/${source}/characters/milo.png`, Buffer.from('p'), 'image/png')
    await projects.updateProject(source, {
      artStyle: 'Watercolor',
      tone: 'Warm',
      musicUrl: music.url,
      musicName: 'song.mp3',
      textOverlays: false,
      voice: { provider: 'gemini', voice: 'Puck', style: 'playful' },
    })
    const database = await db()
    await database.insert(schema.characters).values({
      id: crypto.randomUUID(),
      projectId: source,
      name: 'Milo',
      description: 'Yellow hoodie',
      images: [{ url: avatar.url, key: avatar.key }],
    })

    const row = await series.createSeriesFromProject(source, 'Ocean Oddities', 'One creature per episode')
    expect((await projects.getProjectRow(source)).seriesId).toBe(row.id)
    const t = row.template
    expect(t).toMatchObject({ format: 'portrait', artStyle: 'Watercolor', tone: 'Warm', textOverlays: false })
    expect(t.voice).toEqual({ provider: 'gemini', voice: 'Puck', style: 'playful' })
    expect(t.musicUrl).not.toBe(music.url)
    expect(stored(keyOfUrl(t.musicUrl as string))).toBe(true)
    expect(t.characters[0].images[0].url).not.toBe(avatar.url)

    const episode = await projects.createProject({
      title: '',
      topic: 'Blobfish',
      format: 'landscape',
      series: { id: row.id, template: t },
    })
    const full = await projects.getProjectFull(episode)
    expect(full.project).toMatchObject({
      format: 'portrait',
      artStyle: 'Watercolor',
      seriesId: row.id,
      topic: 'Blobfish',
    })
    expect(full.project.voice?.voice).toBe('Puck')
    expect(full.project.musicUrl).toMatch(new RegExp(`projects/${episode}/music/`))
    expect(full.characters[0].name).toBe('Milo')
    expect(full.characters[0].images[0].url).toMatch(new RegExp(`projects/${episode}/characters/`))

    // Deleting the source project does not touch the series' copies; deleting the series frees them.
    await projects.deleteProject(source)
    expect(stored(keyOfUrl(t.musicUrl as string))).toBe(true)
    await series.deleteSeries(row.id)
    expect(stored(keyOfUrl(t.musicUrl as string))).toBe(false)
    expect(stored(keyOfUrl(full.project.musicUrl as string))).toBe(true)
    expect((await projects.getProjectRow(episode)).seriesId).toBeNull()
  })
})

describe('making a Short', () => {
  async function longVideo() {
    const id = await newProject('landscape')
    const voice = await putFile(`projects/${id}/voiceover/vo.mp3`, Buffer.from('v'), 'audio/mpeg')
    const image = await putFile(`projects/${id}/scenes/s.png`, Buffer.from('i'), 'image/png')
    await projects.updateProject(id, {
      voiceoverUrl: voice.url,
      voiceoverDuration: 100,
      transcript: {
        duration: 100,
        segments: [{ start: 20, end: 30, text: 'Middle part.' }],
        words: [
          { text: 'Middle', start: 21, end: 21.5 },
          { text: 'part.', start: 29, end: 29.6 },
          { text: 'Later', start: 45, end: 45.5 },
        ],
      },
    })
    await projects.replaceScenes(
      id,
      [0, 20, 40, 60, 80].map((start) => ({
        start,
        end: start + 20,
        narration: `Scene at ${start}.`,
        transition: 'crossfade',
      })),
    )
    const scenes = await projects.getScenes(id)
    const database = await db()
    await database.update(schema.scenes).set({ imageUrl: image.url, imageWidth: 1920, imageHeight: 1080 })
    return { id, scenes, image }
  }

  it('makes a 9:16 project from a run of scenes with its own files and shifted captions', async () => {
    const { id, image } = await longVideo()
    const newId = crypto.randomUUID()
    const cut = await putFile(`projects/${newId}/voiceover/short.wav`, Buffer.from('w'), 'audio/wav')
    const shortId = await shorts.createShort({
      sourceId: id,
      newId,
      from: 1,
      to: 2,
      fit: 'contain',
      title: 'The middle',
      voiceover: { url: cut.url, name: 'short.wav', duration: 40 },
    })
    expect(shortId).toBe(newId)
    const full = await projects.getProjectFull(newId)
    expect(full.project).toMatchObject({
      format: 'portrait',
      title: 'The middle',
      sourceProjectId: id,
      voiceoverUrl: cut.url,
      voiceoverDuration: 40,
    })
    expect(full.scenes.map((s) => [s.start, s.end])).toEqual([
      [0, 20],
      [20, 40],
    ])
    expect(full.scenes.every((s) => s.fit === 'contain')).toBe(true)
    expect(full.scenes[0].transition).toBe('cut')
    expect(full.scenes[1].transition).toBe('crossfade')
    expect(full.scenes[0].imageUrl).not.toBe(image.url)
    expect(full.scenes[0].imageUrl).toMatch(new RegExp(`projects/${newId}/scenes/`))
    expect(full.project.transcript?.words.map((w) => [w.text, w.start])).toEqual([
      ['Middle', 1],
      ['part.', 9],
      ['Later', 25],
    ])
  })

  it('refuses a voice-over outside the new project, and parts longer than 3 minutes', async () => {
    const { id } = await longVideo()
    const newId = crypto.randomUUID()
    const elsewhere = await putFile(`projects/${id}/voiceover/x.wav`, Buffer.from('w'), 'audio/wav')
    await expect(
      shorts.createShort({
        sourceId: id,
        newId,
        from: 0,
        to: 1,
        fit: 'cover',
        title: '',
        voiceover: { url: elsewhere.url, name: 'x.wav', duration: 40 },
      }),
    ).rejects.toMatchObject({ status: 400 })
    // Neither a path that climbs back out of the new folder, nor a file on another host.
    for (const url of [
      `/api/files/projects/${newId}/voiceover/../../${id}/voiceover/x.wav`,
      `https://evil.example/projects/${newId}/voiceover/x.wav`,
    ]) {
      await expect(
        shorts.createShort({
          sourceId: id,
          newId,
          from: 0,
          to: 1,
          fit: 'cover',
          title: '',
          voiceover: { url, name: 'x.wav', duration: 40 },
        }),
      ).rejects.toMatchObject({ status: 400 })
    }
    expect(stored(keyOfUrl(elsewhere.url))).toBe(true)
    await projects.updateProject(id, { voiceoverDuration: 400 })
    const database = await db()
    const scenes = await projects.getScenes(id)
    await database
      .update(schema.scenes)
      .set({ start: 300, end: 400 })
      .where(eq(schema.scenes.id, scenes[4].id))
    await expect(
      shorts.createShort({ sourceId: id, newId, from: 0, to: 4, fit: 'cover', title: '', voiceover: null }),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('refuses an archived video, and fails cleanly when a picture is gone', async () => {
    const { id, image } = await longVideo()
    const database = await db()
    await database.update(schema.projects).set({ archived: true }).where(eq(schema.projects.id, id))
    const newId = crypto.randomUUID()
    const voiceover = await putFile(`projects/${newId}/voiceover/vo.wav`, Buffer.from('w'), 'audio/wav')
    const input = {
      sourceId: id,
      newId,
      from: 1,
      to: 2,
      fit: 'cover' as const,
      title: '',
      voiceover: { url: voiceover.url, name: 'vo.wav', duration: 40 },
    }
    await expect(shorts.createShort(input)).rejects.toThrow(/archived/)
    await expect(series.createSeriesFromProject(id, 'From archive', '')).rejects.toThrow(/archived/)

    // Not archived, but its picture was deleted: no Short with missing pictures is left behind.
    await database.update(schema.projects).set({ archived: false }).where(eq(schema.projects.id, id))
    rmSync(localPath(keyOfUrl(image.url)))
    await expect(shorts.createShort(input)).rejects.toThrow(/picture of scene 2/)
    const [left] = await database.select().from(schema.projects).where(eq(schema.projects.id, newId))
    expect(left).toBeUndefined()
  })
})

describe('notifications', () => {
  it('sends to Discord, Telegram and email with what happened', async () => {
    process.env.NOTIFY_DISCORD_WEBHOOK_URL = 'https://discord.test/webhook'
    process.env.NOTIFY_TELEGRAM_BOT_TOKEN = 'bot-token'
    process.env.NOTIFY_TELEGRAM_CHAT_ID = '42'
    process.env.RESEND_API_KEY = 're-key'
    process.env.NOTIFY_EMAIL_TO = 'me@example.com, you@example.com'
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{}'))
    vi.stubGlobal('fetch', fetchMock)
    try {
      const results = await notify.sendNotice({
        kind: 'test',
        title: 'Ready for your approval: Octopus',
        body: 'Title: Why octopuses dream',
        url: 'https://app.test/projects/1',
      })
      expect(results.map((r) => [r.channel, r.ok])).toEqual([
        ['Discord', true],
        ['Telegram', true],
        ['Email', true],
      ])
      const calls = fetchMock.mock.calls.map(([url, init]) => ({
        url,
        body: JSON.parse(init?.body as string),
      }))
      expect(calls[0]).toMatchObject({ url: 'https://discord.test/webhook' })
      expect(calls[0].body.content).toContain('Ready for your approval: Octopus')
      expect(calls[1]).toMatchObject({
        url: 'https://api.telegram.org/botbot-token/sendMessage',
        body: { chat_id: '42' },
      })
      expect(calls[2].body).toMatchObject({
        to: ['me@example.com', 'you@example.com'],
        subject: 'Ready for your approval: Octopus',
      })
    } finally {
      for (const name of [
        'NOTIFY_DISCORD_WEBHOOK_URL',
        'NOTIFY_TELEGRAM_BOT_TOKEN',
        'NOTIFY_TELEGRAM_CHAT_ID',
        'RESEND_API_KEY',
        'NOTIFY_EMAIL_TO',
      ])
        delete process.env[name]
    }
  })

  it('tells you when a video waits for approval, once', async () => {
    process.env.NOTIFY_DISCORD_WEBHOOK_URL = 'https://discord.test/webhook'
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{}'))
    vi.stubGlobal('fetch', fetchMock)
    try {
      const projectId = await newProject()
      const job = await jobs.startJob(projectId, 'publish')
      await jobs.claimJob(job.id, 'w')
      await jobs.applyEvent(job.id, { type: 'waiting', key: 'approve' }, 'w')
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
      expect(JSON.parse(fetchMock.mock.calls[0][1]?.body as string).content).toContain(
        'Ready for your approval',
      )
      // A repeated report of the same state does not send again.
      await jobs.applyEvent(job.id, { type: 'waiting', key: 'approve' })
      await new Promise((r) => setTimeout(r, 50))
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally {
      delete process.env.NOTIFY_DISCORD_WEBHOOK_URL
    }
  })
})

describe('one active job per project', () => {
  it('returns the same job to two requests racing to start it, and refuses a retry beside a newer one', async () => {
    const projectId = await newProject()
    const [a, b] = await Promise.all([jobs.startJob(projectId, 'retime'), jobs.startJob(projectId, 'retime')])
    expect(a.id).toBe(b.id)

    const database = await db()
    await expect(
      database
        .insert(schema.jobs)
        .values({ id: 'second', projectId, type: 'voice', status: 'queued', steps: [], result: {} }),
    ).rejects.toThrow()

    await database.update(schema.jobs).set({ status: 'failed' }).where(eq(schema.jobs.id, a.id))
    const newer = await jobs.startJob(projectId, 'retime')
    expect(newer.id).not.toBe(a.id)
    await expect(jobs.retryJob(a.id)).rejects.toMatchObject({ status: 400 })
  })
})

describe('disconnected channels', () => {
  it('holds an approved upload, and tells the worker to fail instead of skipping YouTube', async () => {
    const channel = await connections.saveChannel({
      youtubeId: 'UC-held',
      title: 'Held',
      email: null,
      refreshToken: 't',
      scope: 'x',
    })
    const projectId = await newProject()
    const database = await db()
    const project = await projects.getProjectRow(projectId)
    await database
      .update(schema.projects)
      .set({
        channelId: channel.id,
        channelYoutubeId: 'UC-held',
        post: { ...project.post, title: 'A title' },
      })
      .where(eq(schema.projects.id, projectId))
    const job = await jobs.startJob(projectId, 'publish')
    await jobs.claimJob(job.id, 'worker-a')
    await jobs.applyEvent(job.id, { type: 'waiting', key: 'approve' }, 'worker-a')

    await connections.deleteChannel(channel.id)
    await expect(jobs.approveJob(job.id)).rejects.toMatchObject({ status: 400 })
    const payload = await jobs.buildPayload(job.id, new Request('http://localhost/'))
    expect(payload.google.youtubeRefreshToken).toBeNull()
    expect(payload.google.youtubeChannelMissing).toBe(true)
  })

  it('remembers channels from before multi-channel support', async () => {
    const database = await db()
    await database.insert(schema.channels).values([
      { id: 'legacy-a', youtubeId: null, title: 'Legacy A', refreshToken: 't', isDefault: false },
      { id: 'legacy-b', youtubeId: null, title: 'Legacy B', refreshToken: 't', isDefault: false },
    ])
    const onA = await newProject()
    const onB = await newProject()
    await database.update(schema.projects).set({ channelId: 'legacy-a' }).where(eq(schema.projects.id, onA))
    await database.update(schema.projects).set({ channelId: 'legacy-b' }).where(eq(schema.projects.id, onB))

    // Reconnecting fills in the id on its projects too.
    await connections.saveChannel({
      youtubeId: 'UC-a',
      title: 'Legacy A',
      email: null,
      refreshToken: 't2',
      scope: 'x',
    })
    expect((await projects.getProjectRow(onA)).channelYoutubeId).toBe('UC-a')

    // Disconnected before its id was known (and YouTube can't be asked): its videos wait, never
    // falling back to the default channel.
    await connections.deleteChannel('legacy-b')
    const b = await projects.getProjectRow(onB)
    expect(b.channelYoutubeId).toBe('disconnected:legacy-b')
    expect(await connections.channelFor(b.channelId, b.channelYoutubeId)).toBeNull()
  })

  it('never leaves the channels without exactly one default', async () => {
    const before = (await connections.defaultChannel())?.id
    await connections.setDefaultChannel('no-such-channel')
    expect((await connections.defaultChannel())?.id).toBe(before)
    expect((await connections.listChannels()).filter((c) => c.isDefault)).toHaveLength(1)
  })
})

describe('daily cron and stats', () => {
  it('stays closed on a password-protected app without CRON_SECRET', async () => {
    process.env.APP_PASSWORD = 'secret'
    try {
      expect((await cron.GET(new Request('http://localhost/api/cron'))).status).toBe(401)
      expect((await hourly.GET(new Request('http://localhost/api/cron/hourly'))).status).toBe(401)
    } finally {
      delete process.env.APP_PASSWORD
    }
  })

  it('runs the hourly check with the right secret only', async () => {
    vi.stubEnv('CRON_SECRET', 'tick')
    try {
      const call = (authorization?: string) =>
        hourly.GET(
          new Request('http://localhost/api/cron/hourly', {
            headers: authorization ? { authorization } : {},
          }),
        )
      expect((await call()).status).toBe(401)
      expect((await call('Bearer nope')).status).toBe(401)
      const ok = await call('Bearer tick')
      expect(ok.status).toBe(200)
      expect(await ok.json()).toEqual({ notes: [] })
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('leaves videos for the next refresh when out of time, without asking YouTube', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const result = await analytics.refreshStats({ force: true, deadlineMs: -1 })
    expect(result.updated).toBe(0)
    expect(result.notes.join(' ')).toMatch(/next refresh/)
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('channel niche', () => {
  const json = (body: unknown, method = 'POST') =>
    new Request('http://localhost/api', {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  const patchCharacter = (id: string, body: unknown) =>
    libraryItemRoute.PATCH(json(body, 'PATCH'), { params: Promise.resolve({ id }) })

  it('creates a library character directly and only accepts images from its own folder', async () => {
    const created = await (
      await libraryRoute.POST(json({ name: 'Cappy', description: 'Brown capybara' }), undefined)
    ).json()
    expect(created).toMatchObject({ name: 'Cappy', images: [] })

    const elsewhere = await putFile('projects/other/characters/x.png', Buffer.from('x'), 'image/png')
    expect((await patchCharacter(created.id, { images: [elsewhere] })).status).toBe(400)

    const own = await putFile(`library/characters/${created.id}/cappy.png`, Buffer.from('c'), 'image/png')
    const saved = await (await patchCharacter(created.id, { images: [own] })).json()
    expect(saved.images).toEqual([own])
    // Removing an image deletes its file.
    await patchCharacter(created.id, { images: [] })
    expect(stored(keyOfUrl(own.url))).toBe(false)
  })

  it('starts new videos from the niche: brief, script notes and the main character with images', async () => {
    const narrator = await (
      await libraryRoute.POST(json({ name: 'Cappy', description: 'Chubby 2D capybara' }), undefined)
    ).json()
    const image = await putFile(`library/characters/${narrator.id}/cappy.png`, Buffer.from('c'), 'image/png')
    await patchCharacter(narrator.id, { images: [image] })
    await settingsModule.saveSettings({
      ...DEFAULT_SETTINGS,
      niche: {
        description: 'Funny 2D cartoon about Cappy the capybara',
        narration: 'Cappy narrates in third person: "Capybara wants to eat."',
        audience: 'Kids and adults',
        tone: 'Funny, warm',
        artStyle: '2D cartoon, flat colors',
        targetMinutes: 6,
        pace: 8,
        characterIds: [narrator.id, 'deleted-character'],
        market: '',
      },
    })
    try {
      const id = await newProject('landscape')
      const project = await projects.getProjectRow(id)
      expect(project).toMatchObject({
        audience: 'Kids and adults',
        tone: 'Funny, warm',
        artStyle: '2D cartoon, flat colors',
        targetMinutes: 6,
        pace: 8,
      })
      expect(project.notes).toContain('Channel: Funny 2D cartoon about Cappy the capybara')
      expect(project.notes).toContain('Narration: Cappy narrates in third person')
      const [cast] = await projects.getCharacters(id)
      expect(cast).toMatchObject({ name: 'Cappy', description: 'Chubby 2D capybara', position: 0 })
      expect(cast.images).toHaveLength(1)
      expect(cast.images[0].key.startsWith(`projects/${id}/characters/`)).toBe(true)
      expect(stored(cast.images[0].key)).toBe(true)

      // Shorts keep their short length and quick pace, but get the same narrator and notes.
      const short = await projects.getProjectRow(await newProject('portrait'))
      expect(short).toMatchObject({ targetMinutes: 1, pace: 3, audience: 'Kids and adults' })
      expect(await projects.getCharacters(short.id)).toHaveLength(1)

      // A series episode uses its series' setup instead.
      const fromSeries = await series.createSeriesFromProject(id, 'Cappy specials', '')
      const episode = await projects.createProject({
        title: 'Episode',
        topic: '',
        format: 'landscape',
        series: { id: fromSeries.id, template: fromSeries.template },
      })
      expect((await projects.getProjectRow(episode)).notes).toBe(project.notes)
      expect(await projects.getCharacters(episode)).toHaveLength(1)
    } finally {
      await settingsModule.saveSettings(DEFAULT_SETTINGS)
    }
  })

  it('fills the niche in for settings saved before it existed', async () => {
    const { niche: _dropped, ...old } = DEFAULT_SETTINGS
    await settingsModule.saveSettings(old as typeof DEFAULT_SETTINGS)
    expect((await settingsModule.getSettings()).niche).toEqual(DEFAULT_SETTINGS.niche)
    await settingsModule.saveSettings(DEFAULT_SETTINGS)
  })
})

describe('files sent by the browser', () => {
  const patch = (body: unknown) =>
    new Request('http://localhost/api', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) })

  it("only accepts the project's own files, so replacing one never deletes another project's", async () => {
    const id = await newProject()
    const other = await newProject()
    const theirs = await putFile(`projects/${other}/music/song.mp3`, Buffer.from('m'), 'audio/mpeg')
    const mine = await putFile(`projects/${id}/music/song.mp3`, Buffer.from('m'), 'audio/mpeg')
    expect((await projectRoute.PATCH(patch({ musicUrl: theirs.url }), ctx(id))).status).toBe(400)
    // The thumbnail folder is not the music folder either.
    const thumb = await putFile(`projects/${id}/thumbnail/t.png`, Buffer.from('t'), 'image/png')
    expect((await projectRoute.PATCH(patch({ musicUrl: thumb.url }), ctx(id))).status).toBe(400)
    expect((await projectRoute.PATCH(patch({ musicUrl: mine.url }), ctx(id))).status).toBe(200)
    expect((await projectRoute.PATCH(patch({ musicUrl: null }), ctx(id))).status).toBe(200)
    expect(stored(keyOfUrl(theirs.url))).toBe(true)

    await projects.replaceScenes(id, [{ start: 0, end: 5, narration: 'Capybara wants to eat.' }])
    const [scene] = await projects.getScenes(id)
    const theirImage = await putFile(`projects/${other}/scenes/x.png`, Buffer.from('i'), 'image/png')
    expect((await sceneRoute.PATCH(patch({ imageUrl: theirImage.url }), ctx(scene.id))).status).toBe(400)
    const myImage = await putFile(`projects/${id}/scenes/x.png`, Buffer.from('i'), 'image/png')
    expect((await sceneRoute.PATCH(patch({ imageUrl: myImage.url }), ctx(scene.id))).status).toBe(200)

    const database = await db()
    const characterId = crypto.randomUUID()
    await database
      .insert(schema.characters)
      .values({ id: characterId, projectId: id, name: 'Cappy', images: [] })
    expect((await characterRoute.PATCH(patch({ images: [theirImage] }), ctx(characterId))).status).toBe(400)
    const avatar = await putFile(`projects/${id}/characters/cappy.png`, Buffer.from('c'), 'image/png')
    expect((await characterRoute.PATCH(patch({ images: [avatar] }), ctx(characterId))).status).toBe(200)
    expect(stored(keyOfUrl(theirImage.url))).toBe(true)
  })
})

describe('the free worker', () => {
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) })

  it('moves a video that missed its posting time to the next free slot, and reserves it', async () => {
    process.env.WORKER_SECRET = 'test-secret'
    try {
      const id = await newProject()
      const database = await db()
      await database
        .update(schema.projects)
        .set({ scheduledAt: new Date(Date.now() - 60_000) })
        .where(eq(schema.projects.id, id))
      const job = await jobs.startJob(id, 'publish')
      await jobs.claimJob(job.id, 'worker-a')
      const ask = (headers: Record<string, string>) =>
        rescheduleRoute.POST(new Request('http://localhost/api', { method: 'POST', headers }), ctx(job.id))

      expect((await ask({})).status).toBe(401)
      const auth = { authorization: 'Bearer test-secret' }
      expect((await ask({ ...auth, 'x-cutroom-runner': 'worker-b' })).status).toBe(409)
      const { at } = await (await ask({ ...auth, 'x-cutroom-runner': 'worker-a' })).json()
      expect(new Date(at).getTime()).toBeGreaterThan(Date.now() + 14 * 60_000)
      expect((await projects.getProjectRow(id)).scheduledAt?.toISOString()).toBe(at)
    } finally {
      delete process.env.WORKER_SECRET
    }
  })

  it('deletes AI voice-over parts an earlier voice job kept, once a new one starts', async () => {
    const id = await newProject()
    const part = await putFile(`projects/${id}/voiceover/parts/part-001.mp3`, Buffer.from('p'), 'audio/mpeg')
    const earlier = await jobs.startJob(id, 'voice')
    const database = await db()
    await database
      .update(schema.jobs)
      .set({
        status: 'failed',
        result: {
          voiceParts: [
            { text: 'Capybara wants to eat.', url: part.url, key: part.key, duration: 1, words: [] },
          ],
        },
      })
      .where(eq(schema.jobs.id, earlier.id))
    await jobs.startJob(id, 'voice')
    expect(stored(part.key)).toBe(false)
    expect((await jobRow(earlier.id)).result.voiceParts).toBeUndefined()
  })
})

describe('ideas of your own', () => {
  const post = (body: unknown) =>
    ownIdeaRoute.POST(
      new Request('http://localhost/api', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      undefined,
    )

  it('adds them to the backlog as new ideas, and checks the title and series', async () => {
    const idea = await (await post({ title: '  Capybara meets a duck ', angle: 'They share a pond.' })).json()
    expect(idea).toMatchObject({ title: 'Capybara meets a duck', angle: 'They share a pond.', status: 'new' })
    const database = await db()
    const [row] = await database.select().from(schema.ideas).where(eq(schema.ideas.id, idea.id))
    expect(row.status).toBe('new')
    expect((await post({ title: '   ' })).status).toBe(400)
    expect((await post({ title: 'X', seriesId: 'no-such-series' })).status).toBe(404)
  })
})

describe('Shorts made after posting', () => {
  it('lets the worker running the publish job make a 9:16 Short draft from its video', async () => {
    process.env.WORKER_SECRET = 'test-secret'
    try {
      const id = await newProject('landscape')
      const image = await putFile(`projects/${id}/scenes/cappy.png`, Buffer.from('i'), 'image/png')
      await projects.replaceScenes(
        id,
        [0, 30, 60, 90].map((start) => ({ start, end: start + 30, narration: `Cappy at ${start}.` })),
      )
      const database = await db()
      await database.update(schema.scenes).set({ imageUrl: image.url }).where(eq(schema.scenes.projectId, id))
      await projects.updateProject(id, { voiceoverDuration: 120 })
      const job = await jobs.startJob(id, 'publish')
      await jobs.claimJob(job.id, 'worker-a')

      const newId = crypto.randomUUID()
      const voice = await putFile(
        `projects/${newId}/voiceover/short-voiceover.mp3`,
        Buffer.from('v'),
        'audio/mpeg',
      )
      const ask = (headers: Record<string, string>, jobId = job.id) =>
        workerShortsRoute.POST(
          new Request('http://localhost/api', {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...headers },
            body: JSON.stringify({
              newId,
              from: 1,
              to: 2,
              title: 'Cappy in a minute',
              voiceover: { url: voice.url, name: 'short-voiceover.mp3', duration: 60 },
            }),
          }),
          { params: Promise.resolve({ id: jobId }) },
        )
      const auth = { authorization: 'Bearer test-secret', 'x-cutroom-runner': 'worker-a' }
      expect((await ask({})).status).toBe(401)
      expect((await ask(auth, 'no-such-job')).status).toBe(404)

      const response = await ask(auth)
      expect(response.status).toBe(200)
      const { id: shortId } = await response.json()
      expect(shortId).toBe(newId)
      const short = await projects.getProjectRow(shortId)
      expect(short).toMatchObject({ format: 'portrait', title: 'Cappy in a minute', voiceoverUrl: voice.url })
      const shortScenes = await projects.getScenes(shortId)
      expect(shortScenes).toHaveLength(2)
      expect(
        shortScenes.every((s) => s.fit === 'contain' && s.imageUrl?.includes(`projects/${shortId}/`)),
      ).toBe(true)
    } finally {
      delete process.env.WORKER_SECRET
    }
  })
})

describe('layered scenes', () => {
  const json = (body: unknown, method = 'POST') =>
    new Request('http://localhost/api', {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) })

  it('builds scenes from Library backgrounds and poses, keeps them while in use, and lets the AI pick', async () => {
    const cappy = await (await libraryRoute.POST(json({ name: 'Cappy', description: '' }), undefined)).json()
    const happy = await putFile(`library/characters/${cappy.id}/happy.png`, Buffer.from('h'), 'image/png')
    const pose = { id: 'p1', name: 'Happy', ...happy, blinkUrl: null, blinkKey: null }
    expect((await libraryItemRoute.PATCH(json({ poses: [pose] }, 'PATCH'), ctx(cappy.id))).status).toBe(200)

    const backgroundId = crypto.randomUUID()
    const file = await putFile(
      `library/backgrounds/${backgroundId}/kitchen.png`,
      Buffer.from('k'),
      'image/png',
    )
    // A background must be uploaded to its own folder.
    const wrong = await backgroundsRoute.POST(
      json({ id: crypto.randomUUID(), name: 'Kitchen', ...file }),
      undefined,
    )
    expect(wrong.status).toBe(400)
    const kitchen = await (
      await backgroundsRoute.POST(json({ id: backgroundId, name: 'Kitchen', ...file }), undefined)
    ).json()

    const id = await newProject()
    await projects.replaceScenes(id, [
      { start: 0, end: 4, narration: 'Cappy wakes up hungry.' },
      { start: 4, end: 8, narration: 'Cappy finds a watermelon.' },
      { start: 8, end: 12, narration: 'Cappy shares it.' },
    ])
    const [first, second, third] = await projects.getScenes(id)
    const layer = {
      backgroundUrl: kitchen.url,
      background: 'Kitchen',
      poseUrl: happy.url,
      blinkUrl: null,
      character: 'Cappy',
      pose: 'Happy',
      side: 'left',
    }
    // Only the Library's files can be layers.
    const other = await putFile(`projects/${id}/scenes/x.png`, Buffer.from('x'), 'image/png')
    expect(
      (await sceneRoute.PATCH(json({ layer: { ...layer, poseUrl: other.url } }, 'PATCH'), ctx(first.id)))
        .status,
    ).toBe(400)
    expect((await sceneRoute.PATCH(json({ layer }, 'PATCH'), ctx(first.id))).status).toBe(200)

    // In use by a video not posted yet: neither the pose nor the background can go.
    expect((await libraryItemRoute.PATCH(json({ poses: [] }, 'PATCH'), ctx(cappy.id))).status).toBe(400)
    expect((await backgroundRoute.DELETE(json({}, 'DELETE'), ctx(kitchen.id))).status).toBe(400)
    expect(stored(keyOfUrl(happy.url))).toBe(true)

    // An eyes-closed version added later reaches the scenes using the pose.
    const blink = await putFile(
      `library/characters/${cappy.id}/happy-blink.png`,
      Buffer.from('b'),
      'image/png',
    )
    await libraryItemRoute.PATCH(
      json({ poses: [{ ...pose, blinkUrl: blink.url, blinkKey: blink.key }] }, 'PATCH'),
      ctx(cappy.id),
    )
    expect((await projects.getScenes(id))[0].layer?.blinkUrl).toBe(blink.url)

    // The AI fills the scenes still without a picture; a scene with its own image is left alone.
    const image = await putFile(`projects/${id}/scenes/third.png`, Buffer.from('i'), 'image/png')
    await sceneRoute.PATCH(json({ imageUrl: image.url }, 'PATCH'), ctx(third.id))
    pickSceneLayers.mockResolvedValueOnce([
      { background: 'kitchen', character: 'Cappy', pose: 'happy', side: 'right' },
    ])
    const response = await composeRoute.POST(json({}), ctx(id))
    expect(response.status).toBe(200)
    const asked = pickSceneLayers.mock.calls[0][0]
    expect(asked.scenes).toEqual([{ narration: 'Cappy finds a watermelon.', visual: '' }])
    expect(asked.backgrounds).toEqual(['Kitchen'])
    expect(asked.characters).toEqual([{ name: 'Cappy', poses: ['Happy'] }])
    const after = await projects.getScenes(id)
    expect(after.find((s) => s.id === second.id)?.layer).toMatchObject({
      backgroundUrl: kitchen.url,
      poseUrl: happy.url,
      blinkUrl: blink.url,
      side: 'right',
    })
    expect(after.find((s) => s.id === third.id)?.layer).toBeNull()
  })
})

describe('pictures for the thumbnail maker', () => {
  const get = (url: string) =>
    pictureRoute.GET(new Request(`http://localhost/api/picture?url=${encodeURIComponent(url)}`), undefined)

  it("serves the app's own pictures from its origin, and nothing else", async () => {
    const own = await putFile('library/backgrounds/b1/kitchen.png', Buffer.from('png'), 'image/png')
    const response = await get(own.url)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/png')
    expect(Buffer.from(await response.arrayBuffer()).toString()).toBe('png')
    expect((await get('https://example.com/library/x.png')).status).toBe(400)
    expect((await get('/api/files/../secrets.png')).status).toBe(400)
    const audio = await putFile('projects/p9/music/song.mp3', Buffer.from('m'), 'audio/mpeg')
    expect((await get(audio.url)).status).toBe(400)
  })
})

describe('comment insights', () => {
  it('reads the newest videos of a channel, sums them up, and reads again weekly from the cron', async () => {
    vi.stubEnv('GOOGLE_CLIENT_ID', 'id')
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'secret')
    vi.stubEnv('GEMINI_API_KEY', 'key')
    try {
      const database = await db()
      const channelId = 'comments-channel'
      await database
        .insert(schema.channels)
        .values({ id: channelId, youtubeId: 'UC-comments', title: 'Cappy Tales', refreshToken: 'r' })
      const quiet = await newProject()
      const loud = await newProject()
      await database
        .update(schema.projects)
        .set({
          youtubeVideoId: 'quiet',
          channelId,
          scheduledAt: new Date('2026-01-01'),
          stats: {
            views: 10,
            likes: 0,
            comments: 0,
            watchMinutes: null,
            averageViewSeconds: null,
            averageViewPercent: null,
            subscribersGained: null,
            publishedAt: null,
            fetchedAt: new Date().toISOString(),
          },
        })
        .where(eq(schema.projects.id, quiet))
      await database
        .update(schema.projects)
        .set({
          youtubeVideoId: 'loud',
          channelId,
          scheduledAt: new Date('2026-02-01'),
          title: 'Cappy wants pizza',
        })
        .where(eq(schema.projects.id, loud))

      videoComments.mockResolvedValue([{ text: 'Make one about Cappy at the beach!', likes: 12 }])
      summarizeComments.mockResolvedValueOnce({
        summary: 'Viewers love Cappy.',
        liked: ['The voice'],
        requests: [{ title: 'Cappy at the beach', angle: 'Sand everywhere.' }],
        improve: [],
        questions: [],
      })
      const request = new Request('http://localhost/api', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ channelId }),
      })
      const response = await commentsRoute.POST(request, undefined)
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        channelId,
        videos: 1,
        comments: 1,
        insights: { summary: 'Viewers love Cappy.' },
      })
      // The video known to have no comments isn't read.
      expect(videoComments.mock.calls.map((call) => call[1])).toEqual(['loud'])
      expect(summarizeComments.mock.calls[0][0]).toMatchObject({
        channel: 'Cappy Tales',
        videos: [{ title: 'Cappy wants pizza' }],
      })

      // The cron reads one channel a day, each once a week: other channels first, not this one.
      videoComments.mockResolvedValue([])
      const drain = async () => {
        const notes: (string | null)[] = []
        for (let i = 0; i < 10; i++) {
          const note = await comments.readDueComments()
          if (!note) break
          notes.push(note)
        }
        return notes
      }
      expect(await drain()).not.toContain('Read the comments on Cappy Tales.')
      await database
        .update(schema.commentInsights)
        .set({ updatedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000) })
        .where(eq(schema.commentInsights.channelId, channelId))
      expect(await drain()).toEqual(['Read the comments on Cappy Tales.'])
      const latest = (await comments.listInsights()).find((i) => i.channelId === channelId)
      // No comments this time: nothing for Gemini to read.
      expect(latest?.insights.summary).toBe('No comments on the newest videos yet.')
      expect(summarizeComments).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('a comment for viewers', () => {
  it('posts it once the video is out, skips videos made for kids, and never tries twice', async () => {
    vi.stubEnv('GOOGLE_CLIENT_ID', 'id')
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'secret')
    try {
      const database = await db()
      const channelId = 'comment-post-channel'
      await database
        .insert(schema.channels)
        .values({ id: channelId, youtubeId: 'UC-post', title: 'Cappy Daily', refreshToken: 'r' })
      const video = async (youtubeVideoId: string, post: Record<string, unknown>) => {
        const id = await newProject()
        const [row] = await database.select().from(schema.projects).where(eq(schema.projects.id, id))
        await database
          .update(schema.projects)
          .set({ youtubeVideoId, channelId, scheduledAt: new Date(), post: { ...row.post, ...post } })
          .where(eq(schema.projects.id, id))
        return id
      }
      const live = await video('live', { comment: 'What should Cappy eat next? 🍉' })
      const later = await video('later', { comment: 'Guess the snack!' })
      const kids = await video('kids', { comment: 'Hi!', madeForKids: true })
      const closed = await video('closed', { comment: 'Hello?' })
      await video('silent', { comment: '' })

      const counters = (privacy: string) => ({ views: 0, likes: 0, comments: 0, publishedAt: null, privacy })
      vi.mocked(google.videoStatistics).mockResolvedValue(
        new Map([
          ['live', counters('public')],
          ['later', counters('private')],
          ['closed', counters('public')],
        ]),
      )
      postComment.mockImplementation(async (_client, videoId: string) => {
        if (videoId === 'closed') throw new Error('Comments are turned off.')
        return `c-${videoId}`
      })
      const notes = await comments.postDueComments([live, later, kids, closed])
      expect(postComment.mock.calls.map((call) => [call[1], call[2]])).toEqual([
        ['live', 'What should Cappy eat next? 🍉'],
        ['closed', 'Hello?'],
      ])
      expect(notes.join(' ')).toContain('Comments are turned off.')
      const commentOf = async (id: string) =>
        (await database.select().from(schema.projects).where(eq(schema.projects.id, id)))[0].commentId
      expect(await commentOf(live)).toBe('c-live')
      // Still private (scheduled): waits for the next check.
      expect(await commentOf(later)).toBeNull()
      expect(await commentOf(kids)).toBeNull()
      // Refused: not tried again.
      expect(await commentOf(closed)).toBe('')

      postComment.mockClear()
      await comments.postDueComments([live, closed])
      expect(postComment).not.toHaveBeenCalled()
    } finally {
      vi.mocked(google.videoStatistics).mockReset()
      vi.unstubAllEnvs()
    }
  })
})

describe('pose shopping list', () => {
  it('asks Gemini about the poses a character lacks, from the scripts that feature it', async () => {
    const created = await (
      await libraryRoute.POST(
        new Request('http://localhost/api', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Pip', description: 'A tiny hamster' }),
        }),
        undefined,
      )
    ).json()
    const happy = await putFile(`library/characters/${created.id}/happy.png`, Buffer.from('h'), 'image/png')
    await libraryItemRoute.PATCH(
      new Request('http://localhost/api', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          poses: [{ id: 'p', name: 'Happy', ...happy, blinkUrl: null, blinkKey: null }],
        }),
      }),
      { params: Promise.resolve({ id: created.id }) },
    )
    const featuring = await newProject()
    await projects.updateProject(featuring, { script: 'Pip runs to the wheel. Pip is shocked!' })
    const other = await newProject()
    await projects.updateProject(other, { script: 'A video about octopuses.' })
    suggestPoses.mockResolvedValueOnce([{ name: 'shocked', why: 'Pip is shocked.', prompt: 'Pip, shocked.' }])

    const response = await suggestPosesRoute.POST(new Request('http://localhost/api', { method: 'POST' }), {
      params: Promise.resolve({ id: created.id }),
    })
    expect(response.status).toBe(200)
    expect((await response.json()).suggestions).toEqual([
      { name: 'shocked', why: 'Pip is shocked.', prompt: 'Pip, shocked.' },
    ])
    const asked = suggestPoses.mock.calls[0][0]
    expect(asked.character).toEqual({ name: 'Pip', description: 'A tiny hamster' })
    expect(asked.have).toEqual(['Happy'])
    expect(asked.scripts).toEqual(['Pip runs to the wheel. Pip is shocked!'])
  })
})

describe('weekly drafts', () => {
  const scene = (narration: string, visual: string) => ({
    narration,
    visual,
    imagePrompt: '',
    characters: [],
    shot: '',
    motion: 'zoom-in' as const,
    onScreenText: '',
    transition: 'cut' as const,
    accent: 'none' as const,
    accentWord: '',
    notes: '',
  })

  it('queues the newest idea as a draft once a day, up to the number a week, and writes it in a run of its own', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'key')
    const database = await db()
    const before = await settingsModule.getSettings()
    try {
      await database.delete(schema.tasks)
      // Off: nothing happens.
      expect(await drafting.runAutopilot()).toBeNull()
      await settingsModule.saveSettings({ ...before, autopilot: { perWeek: 1 } })
      await database.update(schema.ideas).set({ status: 'dismissed' })
      await database.insert(schema.ideas).values([
        { id: 'old-idea', title: 'Cappy and the rain', angle: '', createdAt: new Date('2026-01-01') },
        { id: 'new-idea', title: 'Cappy at the beach', angle: 'Sand everywhere.', createdAt: new Date() },
      ])

      // The cron only queues the draft: no Gemini in its own request.
      const note = await drafting.runAutopilot()
      expect(note).toBe('Autopilot: "Cappy at the beach" is queued to be written.')
      const [idea] = await database.select().from(schema.ideas).where(eq(schema.ideas.id, 'new-idea'))
      expect(idea.status).toBe('used')
      const projectId = idea.projectId as string
      expect(await projects.getProjectRow(projectId)).toMatchObject({ autopilot: true, script: '' })
      expect(vi.mocked(ai.draftScript)).not.toHaveBeenCalled()
      expect(await tasks.activeTasks(projectId)).toMatchObject([{ kind: 'autopilot', status: 'queued' }])
      // While it waits, the script can't be written over from the project's page.
      await expect(tasks.startTracking(projectId, 'scenes')).rejects.toThrow(
        'Writing the weekly draft is queued for this video.',
      )

      // A run of the queue writes it: the script live with its storyboard.
      vi.mocked(ai.draftScript).mockResolvedValueOnce({
        title: 'Cappy at the beach',
        script: 'Cappy goes to the beach. Sand everywhere!',
        scenes: [scene('Cappy goes to the beach.', 'A beach'), scene('Sand everywhere!', 'Sand')],
        storyboardError: null,
      })
      expect(await taskRunner.runNextTask('http://localhost')).toMatchObject({ kind: 'autopilot' })
      const project = await projects.getProjectRow(projectId)
      expect(project).toMatchObject({ script: 'Cappy goes to the beach. Sand everywhere!' })
      expect((await projects.getScenes(project.id)).map((s) => s.narration)).toEqual([
        'Cappy goes to the beach.',
        'Sand everywhere!',
      ])
      expect(await tasks.activeTasks(projectId)).toEqual([])
      const [task] = await database.select().from(schema.tasks).where(eq(schema.tasks.projectId, projectId))
      expect(task).toMatchObject({ status: 'done', result: { storyboardError: null } })

      // This week's one is made: the older idea waits.
      expect(await drafting.runAutopilot()).toBeNull()
      const [waiting] = await database.select().from(schema.ideas).where(eq(schema.ideas.id, 'old-idea'))
      expect(waiting.status).toBe('new')
    } finally {
      await settingsModule.saveSettings(before)
      vi.mocked(ai.draftScript).mockReset()
      vi.unstubAllEnvs()
    }
  })

  it('keeps the script when only its storyboard fails, and says why', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'key')
    try {
      const id = await newProject()
      await projects.updateProject(id, { topic: 'Cappy at the beach', autopilot: true })
      await tasks.queueBatch([{ kind: 'autopilot', projectId: id }])
      vi.mocked(ai.draftScript).mockResolvedValueOnce({
        title: 'Cappy at the beach',
        script: 'Cappy goes to the beach.',
        scenes: null,
        storyboardError: 'Gemini is overloaded right now. Try again in a minute.',
      })
      await taskRunner.runNextTask('http://localhost')
      expect(await projects.getProjectRow(id)).toMatchObject({ script: 'Cappy goes to the beach.' })
      expect(await projects.getScenes(id)).toEqual([])
      const database = await db()
      const [task] = await database.select().from(schema.tasks).where(eq(schema.tasks.projectId, id))
      expect(task).toMatchObject({
        status: 'done',
        result: { storyboardError: 'Gemini is overloaded right now. Try again in a minute.' },
      })
    } finally {
      vi.mocked(ai.draftScript).mockReset()
      vi.unstubAllEnvs()
    }
  })
})

describe('learning from a channel', () => {
  it('sends the style as Gemini writes it, with the reference and the length known at once', async () => {
    vi.stubEnv('GOOGLE_CLIENT_ID', 'id')
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'secret')
    try {
      vi.mocked(google.channelUploads).mockResolvedValueOnce({
        title: 'Big Habits',
        description: '',
        videos: [{ title: 'How to study', description: '', seconds: 420, views: 20000, thumbnail: null }],
      })
      vi.mocked(ai.learnChannelStyle).mockImplementationOnce(async (_input, events) => {
        events?.onPartial?.({ description: 'Cappy explains habits.' })
        return {
          description: 'Cappy explains habits.',
          narration: 'Simply.',
          audience: 'Adults',
          tone: 'Funny',
          artStyle: 'Marker drawings',
          pace: 3,
          ideas: [],
        }
      })
      const events = await eventsOf(
        await learnStyleRoute.POST(live({ url: 'https://www.youtube.com/@bighabits' }), undefined),
      )
      expect(events.map((e) => e.type)).toEqual(['partial', 'done'])
      expect(events[0].data).toMatchObject({
        reference: { title: 'Big Habits' },
        videos: 1,
        suggestion: { description: 'Cappy explains habits.', targetMinutes: 7 },
      })
      expect(events[1].data.suggestion).toMatchObject({ pace: 3, targetMinutes: 7 })
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("reads the channel's long videos and suggests a niche in its style, then guides titles", async () => {
    vi.stubEnv('GOOGLE_CLIENT_ID', 'id')
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'secret')
    try {
      const video = (title: string, seconds: number, views: number) => ({
        title,
        description: '',
        seconds,
        views,
        thumbnail: null,
      })
      vi.mocked(google.channelUploads).mockResolvedValueOnce({
        title: 'Big Habits',
        description: 'Habits, explained simply.',
        videos: [
          video('5 habits for focus', 300, 9000),
          video('Short one', 40, 99000),
          video('How to study', 420, 20000),
          video('Morning routine', 480, 500),
        ],
      })
      vi.mocked(ai.learnChannelStyle).mockResolvedValueOnce({
        description: 'Cappy explains habits.',
        narration: 'Cappy speaks simply.',
        audience: 'Teens and adults',
        tone: 'Funny',
        artStyle: 'Crude marker drawings',
        pace: 3,
        ideas: [{ title: 'Cappy fixes his sleep', angle: 'Bedtime, explained.' }],
      })
      const response = await learnStyleRoute.POST(
        new Request('http://localhost/api', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ url: 'https://www.youtube.com/@bighabits' }),
        }),
        undefined,
      )
      expect(response.status).toBe(200)
      const learned = await response.json()
      // Shorts don't count when there are long videos: lengths 5, 7 and 8 minutes.
      expect(learned.suggestion).toMatchObject({
        description: 'Cappy explains habits.',
        targetMinutes: 7,
        pace: 3,
      })
      expect(learned.reference).toEqual({
        url: 'https://www.youtube.com/@bighabits',
        title: 'Big Habits',
        titles: [
          { title: 'How to study', views: 20000 },
          { title: '5 habits for focus', views: 9000 },
          { title: 'Morning routine', views: 500 },
        ],
      })
      expect(vi.mocked(ai.learnChannelStyle).mock.calls[0][0].reference.videos).toHaveLength(3)

      // A channel without posted hits of its own learns its titles from the reference.
      const before = await settingsModule.getSettings()
      await settingsModule.saveSettings({
        ...before,
        niche: { ...before.niche, reference: learned.reference },
      })
      // The default channel has two hits of its own: they come first, the reference fills the rest.
      const titles = await analytics.topTitles(null, null)
      expect(titles.map((t) => t.title)).toEqual([
        'Big hit',
        'Smaller hit',
        'How to study',
        '5 habits for focus',
        'Morning routine',
      ])
      await settingsModule.saveSettings(before)
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('touched-up poses', () => {
  const json = (body: unknown, method = 'POST') =>
    new Request('http://localhost/api', {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) })

  it('replaces a pose a scene uses: the scene follows and the old files go', async () => {
    const zed = await (await libraryRoute.POST(json({ name: 'Zed', description: '' }), undefined)).json()
    const folder = `library/characters/${zed.id}`
    const first = await putFile(`${folder}/wave.png`, Buffer.from('1'), 'image/png')
    const firstBlink = await putFile(`${folder}/wave-blink.png`, Buffer.from('1b'), 'image/png')
    const pose = { id: 'wave', name: 'Wave', ...first, blinkUrl: firstBlink.url, blinkKey: firstBlink.key }
    await libraryItemRoute.PATCH(json({ poses: [pose] }, 'PATCH'), ctx(zed.id))

    const project = await newProject()
    await projects.replaceScenes(project, [{ start: 0, end: 3, narration: 'Zed waves.' }])
    const [scene] = await projects.getScenes(project)
    const layer = {
      backgroundUrl: null,
      background: '',
      poseUrl: first.url,
      blinkUrl: firstBlink.url,
      character: 'Zed',
      pose: 'Wave',
      side: 'center',
    }
    expect((await sceneRoute.PATCH(json({ layer }, 'PATCH'), ctx(scene.id))).status).toBe(200)

    const second = await putFile(`${folder}/wave-clean.png`, Buffer.from('2'), 'image/png')
    const secondBlink = await putFile(`${folder}/wave-clean-blink.png`, Buffer.from('2b'), 'image/png')
    const replaced = { ...pose, ...second, blinkUrl: secondBlink.url, blinkKey: secondBlink.key }
    const response = await libraryItemRoute.PATCH(json({ poses: [replaced] }, 'PATCH'), ctx(zed.id))
    expect(response.status).toBe(200)
    expect((await projects.getScenes(project))[0].layer).toMatchObject({
      poseUrl: second.url,
      blinkUrl: secondBlink.url,
    })
    expect(stored(keyOfUrl(first.url))).toBe(false)
    expect(stored(keyOfUrl(firstBlink.url))).toBe(false)
    expect(stored(keyOfUrl(second.url))).toBe(true)

    // Removing it outright is still refused while the scene uses it.
    expect((await libraryItemRoute.PATCH(json({ poses: [] }, 'PATCH'), ctx(zed.id))).status).toBe(400)
  })
})

describe('channel setup', () => {
  const send = (body: unknown, method = 'POST', url = 'http://localhost/api') =>
    new Request(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

  it('saves the target audience and the ticked-off tips, and fills them in for older settings', async () => {
    const before = await settingsModule.getSettings()
    try {
      const saved = await (
        await settingsRoute.PUT(
          send({ ...before, niche: { ...before.niche, market: 'US' }, setup: { done: ['branding'] } }, 'PUT'),
          undefined,
        )
      ).json()
      expect(saved.niche.market).toBe('US')
      expect(saved.setup).toEqual({ done: ['branding'] })

      // A page from before Channel setup sends neither field, and settings stored then lack both.
      const { setup: _setup, ...older } = before
      const { market: _market, ...olderNiche } = before.niche
      const resaved = await (
        await settingsRoute.PUT(send({ ...older, niche: olderNiche }, 'PUT'), undefined)
      ).json()
      expect(resaved.setup).toEqual({ done: [] })
      expect(resaved.niche.market).toBe('')
      await settingsModule.saveSettings({ ...older, niche: olderNiche } as never)
      const filled = await settingsModule.getSettings()
      expect(filled.setup).toEqual({ done: [] })
      expect(filled.niche.market).toBe('')
    } finally {
      await settingsModule.saveSettings(before)
    }
  })

  it('drafts the channel description and tags only with a Gemini key and a niche', async () => {
    vi.stubEnv('GEMINI_API_KEY', '')
    try {
      const noKey = await setupSuggestRoute.POST(send({}), undefined)
      expect(noKey.status).toBe(400)
      expect((await noKey.json()).error).toMatch(/GEMINI_API_KEY/)

      vi.stubEnv('GEMINI_API_KEY', 'test-key')
      const before = await settingsModule.getSettings()
      await settingsModule.saveSettings({ ...before, niche: { ...before.niche, description: '' } })
      try {
        const noNiche = await setupSuggestRoute.POST(send({}), undefined)
        expect(noNiche.status).toBe(400)
        expect((await noNiche.json()).error).toMatch(/Channel niche/)
      } finally {
        await settingsModule.saveSettings(before)
      }
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('the YouTube channel page', () => {
  const upload = (fields: Record<string, string | File>) => {
    const form = new FormData()
    for (const [key, value] of Object.entries(fields)) form.set(key, value)
    return new Request('http://localhost/api/channel/watermark', { method: 'POST', body: form })
  }
  const errorOf = async (res: Response) => ({ status: res.status, error: (await res.json()).error as string })

  it('checks the watermark image before it goes anywhere near YouTube', async () => {
    expect(await errorOf(await watermarkRoute.POST(upload({ timing: 'end' }), undefined))).toEqual({
      status: 400,
      error: 'Choose an image for the watermark.',
    })
    const gif = new File([new Uint8Array([1, 2, 3])], 'w.gif', { type: 'image/gif' })
    expect((await errorOf(await watermarkRoute.POST(upload({ file: gif }), undefined))).error).toMatch(
      /PNG or JPG/,
    )
    const huge = new File([new Uint8Array(1024 * 1024 + 1)], 'w.png', { type: 'image/png' })
    expect((await errorOf(await watermarkRoute.POST(upload({ file: huge }), undefined))).error).toMatch(
      /1 MB/,
    )
    const png = new File([new Uint8Array([1, 2, 3])], 'w.png', { type: 'image/png' })
    expect(
      (await errorOf(await watermarkRoute.POST(upload({ file: png, timing: 'sometimes' }), undefined))).error,
    ).toMatch(/when the watermark shows/)
    expect(
      (
        await errorOf(
          await watermarkRoute.POST(upload({ file: png, timing: 'custom', start: '-3' }), undefined),
        )
      ).error,
    ).toMatch(/start time/)
  })

  it('asks for a connected channel and refuses settings YouTube would reject', async () => {
    const database = await db()
    const channels = await database.select().from(schema.channels)
    await database.delete(schema.channels)
    const patch = (body: unknown) =>
      channelRoute.PATCH(
        new Request('http://localhost/api/channel', {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
        undefined,
      )
    try {
      expect(
        (await errorOf(await channelRoute.GET(new Request('http://localhost/api/channel'), undefined))).error,
      ).toMatch(/Connect YouTube/)
      expect((await errorOf(await patch({ trailer: 'abc' }))).error).toMatch(/Connect YouTube/)
      expect((await patch({ trailer: 'not a video id!' })).status).toBe(400)
      expect((await patch({ country: 'Philippines' })).status).toBe(400)
      expect((await patch({ description: 'x'.repeat(1001) })).status).toBe(400)
      const png = new File([new Uint8Array([1, 2, 3])], 'w.png', { type: 'image/png' })
      expect((await errorOf(await watermarkRoute.POST(upload({ file: png }), undefined))).error).toMatch(
        /Connect YouTube/,
      )
    } finally {
      if (channels.length) await database.insert(schema.channels).values(channels)
    }
  })
})

describe('AI for the channel', () => {
  it('needs a Gemini key before drawing a profile picture or banner, and knows only those two', async () => {
    const artRoute = await import('../src/app/api/channel/art/route')
    const send = (body: unknown) =>
      artRoute.POST(
        new Request('http://localhost/api/channel/art', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
        undefined,
      )
    vi.stubEnv('GEMINI_API_KEY', '')
    try {
      const noKey = await send({ kind: 'avatar' })
      expect(noKey.status).toBe(400)
      expect((await noKey.json()).error).toMatch(/GEMINI_API_KEY/)
      expect((await send({ kind: 'poster' })).status).toBe(400)
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('the edit', () => {
  const patch = (body: unknown) =>
    new Request('http://localhost/api', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) })

  it('keeps accents and the sound-effects switch, and goes with series and Shorts', async () => {
    const id = await newProject()
    expect((await projects.getProjectRow(id)).soundEffects).toBe(true)
    await projects.replaceScenes(id, [
      {
        start: 0,
        end: 4,
        narration: 'It went boom.',
        accent: 'shake',
        accentWord: 'boom',
        transition: 'whip',
      },
    ])
    const [scene] = await projects.getScenes(id)
    expect(scene).toMatchObject({ accent: 'shake', accentWord: 'boom', transition: 'whip' })
    expect(
      (await sceneRoute.PATCH(patch({ accent: 'zoom', accentWord: 'went' }), ctx(scene.id))).status,
    ).toBe(200)
    expect((await sceneRoute.PATCH(patch({ accent: 'bounce' }), ctx(scene.id))).status).toBe(400)
    expect((await projectRoute.PATCH(patch({ soundEffects: false }), ctx(id))).status).toBe(200)
    expect((await projects.getProjectFull(id)).project.soundEffects).toBe(false)
    expect((await projects.getScenes(id))[0]).toMatchObject({ accent: 'zoom', accentWord: 'went' })
  })

  it('lets Gemini pick the effects, spaced out, keeping crossfades and dips', async () => {
    const id = await newProject()
    await projects.replaceScenes(id, [
      { start: 0, end: 3, narration: 'First things first.' },
      { start: 3, end: 6, narration: 'Then a big change.', transition: 'crossfade' },
      { start: 6, end: 9, narration: 'And it went boom.' },
      { start: 9, end: 12, narration: 'Boom again.' },
      { start: 12, end: 15, narration: 'A new part.', accent: 'zoom', accentWord: 'part' },
    ])
    vi.mocked(ai.suggestEffects).mockResolvedValueOnce([
      { transition: 'cut', accent: 'zoom', accentWord: 'things' },
      { transition: 'whip', accent: 'zoom', accentWord: 'change' },
      { transition: 'whip', accent: 'shake', accentWord: 'boom' },
      { transition: 'whip', accent: 'shake', accentWord: 'Boom' },
      { transition: 'cut', accent: 'none', accentWord: '' },
    ])
    const response = await effectsRoute.POST(new Request('http://localhost/api', { method: 'POST' }), ctx(id))
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(
      body.scenes.map((s: { transition: string; accent: string; accentWord: string }) => [
        s.transition,
        s.accent,
        s.accentWord,
      ]),
    ).toEqual([
      ['cut', 'zoom', 'things'],
      // The crossfade stays, and no zoom-cut right after another.
      ['crossfade', 'none', ''],
      ['whip', 'shake', 'boom'],
      // Too soon after the last whip and shake.
      ['cut', 'none', ''],
      ['cut', 'none', ''],
    ])
    expect(body.effects).toBe(3)
  })

  it('spaces out the effects of an AI split too', async () => {
    const id = await newProject()
    await projects.updateProject(id, { script: 'One. Two. Three.' })
    const draft = (narration: string) => ({
      narration,
      visual: '',
      imagePrompt: '',
      characters: [],
      shot: '',
      motion: 'zoom-in' as const,
      onScreenText: '',
      transition: 'whip' as const,
      accent: 'zoom' as const,
      accentWord: '',
      notes: '',
    })
    vi.mocked(ai.splitScript).mockResolvedValueOnce([draft('One.'), draft('Two.'), draft('Three.')])
    await drafting.storyboardProject(id)
    expect((await projects.getScenes(id)).map((s) => [s.transition, s.accent])).toEqual([
      ['whip', 'zoom'],
      ['cut', 'none'],
      ['cut', 'zoom'],
    ])
  })
})

describe('writing a script live', () => {
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) })
  beforeEach(() => {
    vi.stubEnv('GEMINI_API_KEY', 'test-key')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })
  const scene = (narration: string) => ({
    narration,
    visual: '',
    imagePrompt: '',
    characters: [],
    shot: '',
    motion: 'zoom-in' as const,
    onScreenText: '',
    transition: 'cut' as const,
    accent: 'none' as const,
    accentWord: '',
    notes: '',
  })
  /** The route's answer, one event per line. */
  const eventsOf = async (response: Response) =>
    (await response.text())
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  const write = (id: string) =>
    draftRoute.POST(
      new Request('http://localhost/api', {
        method: 'POST',
        body: JSON.stringify({ notes: 'Mention ink.' }),
      }),
      ctx(id),
    )

  it('streams the script as it is written, then saves it with its scenes', async () => {
    const id = await newProject()
    await projects.updateProject(id, { title: '' })
    vi.mocked(ai.draftScript).mockImplementationOnce(async (brief, _board, events) => {
      expect(brief.notes).toBe('Mention ink.')
      events?.onTitle?.('Octopus hearts')
      events?.onText?.('Octopuses have three hearts.')
      events?.onText?.(' Two pump blood to the gills.')
      events?.onPart?.(1, 1)
      return {
        title: 'Octopus hearts',
        script: 'Octopuses have three hearts. Two pump blood to the gills.',
        scenes: [scene('Octopuses have three hearts.'), scene('Two pump blood to the gills.')],
        storyboardError: null,
      }
    })
    const response = await write(id)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('application/x-ndjson')
    const events = await eventsOf(response)
    expect(events.map((event) => event.type)).toEqual(['title', 'text', 'text', 'part', 'done'])
    expect(events[1]).toEqual({ type: 'text', add: 'Octopuses have three hearts.' })
    const done = events.at(-1)
    expect(done.storyboardError).toBeNull()
    expect(done.project.project).toMatchObject({
      title: 'Octopus hearts',
      script: 'Octopuses have three hearts. Two pump blood to the gills.',
    })
    expect(done.project.scenes.map((s: { narration: string }) => s.narration)).toEqual([
      'Octopuses have three hearts.',
      'Two pump blood to the gills.',
    ])
  })

  it('keeps the script when its storyboard fails', async () => {
    const id = await newProject()
    await projects.replaceScenes(id, [{ start: 0, end: 3, narration: 'An old scene.' }])
    vi.mocked(ai.draftScript).mockResolvedValueOnce({
      title: 'Octopus hearts',
      script: 'A brand new script about octopuses.',
      scenes: null,
      storyboardError: 'Gemini is busy right now. Try again in a minute.',
    })
    const done = (await eventsOf(await write(id))).at(-1)
    expect(done.storyboardError).toBe('Gemini is busy right now. Try again in a minute.')
    expect(done.project.project.script).toBe('A brand new script about octopuses.')
    // The old scenes stay until a split succeeds.
    expect(done.project.scenes.map((s: { narration: string }) => s.narration)).toEqual(['An old scene.'])
  })

  /** A script of three storyboard parts, 200 words each. */
  const threeParts = () =>
    ['one', 'two', 'three'].map((w) => `${Array.from({ length: 200 }, () => w).join(' ')}.`)
  /** Gemini splitting the script, with which of its parts each run was handed as done before. */
  const splitHanding = (parts: string[], handed: boolean[]) =>
    vi.mocked(ai.splitScript).mockImplementationOnce(async (_input, _events, progress) => {
      handed.push(...parts.map((part) => Boolean(progress?.kept?.(part))))
      return [scene('Part 1.'), scene('Part 2.'), scene('Part 3.')]
    })

  it('goes on with the scenes in the background when they run out of time, from the parts done', async () => {
    const id = await newProject()
    const database = await db()
    await database.delete(schema.tasks)
    later.length = 0
    // The run the queue starts next, as the app's own call: answered, and run below by hand.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 202 })),
    )
    const parts = threeParts()
    vi.mocked(ai.draftScript).mockResolvedValueOnce({
      title: 'Octopus hearts',
      script: parts.join('\n\n'),
      scenes: null,
      storyboardError:
        'Gemini ran out of time: a request may take 4½ minutes at most. Try again in a minute.',
      storyboardCode: 'timeout',
      storyboardDone: [{ text: parts[0], scenes: [scene('Part 1.')] }],
    })
    const done = (await eventsOf(await write(id))).at(-1)
    expect(done).toMatchObject({ type: 'done', storyboardError: null, continuing: true })
    expect(done.project.project.script).toBe(parts.join('\n\n'))
    const queued = (await database.select().from(schema.tasks).where(eq(schema.tasks.projectId, id))).filter(
      (t) => t.status === 'queued',
    )
    expect(queued.map((t) => [t.kind, t.input.storyboard?.parts.map((p) => p.text)])).toEqual([
      ['scenes', [parts[0]]],
    ])
    // Its run starts once the answer is sent.
    expect(later).toHaveLength(1)

    // The run asks only for the parts not done, and saves all the scenes.
    const handed: boolean[] = []
    splitHanding(parts, handed)
    await taskRunner.runNextTask('http://localhost')
    expect(handed).toEqual([true, false, false])
    expect((await projects.getScenes(id)).map((s) => s.narration)).toEqual(['Part 1.', 'Part 2.', 'Part 3.'])
  })

  it('keeps the parts its failed storyboard got done, so splitting again asks only for the rest', async () => {
    const id = await newProject()
    const parts = threeParts()
    vi.mocked(ai.draftScript).mockResolvedValueOnce({
      title: 'Octopus hearts',
      script: parts.join('\n\n'),
      scenes: null,
      storyboardError: 'Gemini is busy right now. Try again in a minute.',
      storyboardCode: 'busy',
      storyboardDone: [{ text: parts[1], scenes: [scene('Part 2.')] }],
    })
    const done = (await eventsOf(await write(id))).at(-1)
    expect(done.storyboardError).toBe(
      'Gemini is busy right now. Try again in a minute. 1 of 3 parts are storyboarded and kept, and trying again goes on from there.',
    )
    expect(done.continuing).toBeUndefined()
    const handed: boolean[] = []
    splitHanding(parts, handed)
    await eventsOf(await scenesRoute.POST(live(), ctx(id)))
    expect(handed).toEqual([false, true, false])
    expect((await projects.getScenes(id)).map((s) => s.narration)).toEqual(['Part 1.', 'Part 2.', 'Part 3.'])
    // Done: splitting again starts from nothing.
    splitHanding(parts, handed)
    await eventsOf(await scenesRoute.POST(live(), ctx(id)))
    expect(handed.slice(3)).toEqual([false, false, false])
  })

  it('says so when the script can’t be written', async () => {
    const id = await newProject()
    vi.mocked(ai.draftScript).mockRejectedValueOnce(
      new ai.AiError(
        "Gemini's free daily limit is used up. It resets at midnight Pacific time.",
        'daily_limit',
      ),
    )
    const events = await eventsOf(await write(id))
    expect(events).toEqual([
      {
        type: 'error',
        error: "Gemini's free daily limit is used up. It resets at midnight Pacific time.",
        code: 'daily_limit',
      },
    ])
  })

  it('answers plainly, before writing anything, without a topic or a Gemini key', async () => {
    const drafts = vi.mocked(ai.draftScript).mock.calls.length
    const id = await newProject()
    await projects.updateProject(id, { topic: '' })
    const noTopic = await write(id)
    expect(noTopic.status).toBe(400)
    expect((await noTopic.json()).error).toMatch(/topic/)
    vi.stubEnv('GEMINI_API_KEY', '')
    const noKey = await write(await newProject())
    expect(noKey.status).toBe(400)
    expect((await noKey.json()).error).toMatch(/GEMINI_API_KEY/)
    expect(vi.mocked(ai.draftScript).mock.calls).toHaveLength(drafts)
  })
})

describe('what viewers watch and search for', () => {
  it('adds up the searches that find the channel and tells the writers where viewers left', async () => {
    const watching = (t: number) =>
      t <= 30 ? 1 - 0.003 * t : t <= 40 ? 0.91 - 0.02 * (t - 30) : 0.71 - 0.003 * (t - 40)
    const posted = await newProject()
    await projects.replaceScenes(posted, [
      { start: 0, end: 30, narration: 'Here is the hook.' },
      { start: 30, end: 40, narration: 'A long boring list.' },
      { start: 40, end: 100, narration: 'The rest.' },
    ])
    const other = await newProject()
    const database = await db()
    const insights = (searchTerms: { term: string; views: number }[], retention: number[] | null) => ({
      retention,
      relative: null,
      searchTerms,
      fetchedAt: new Date().toISOString(),
    })
    await database
      .update(schema.projects)
      .set({
        youtubeVideoId: 'watched-1',
        voiceoverDuration: 100,
        videoInsights: insights(
          [
            { term: 'why cant i sleep', views: 30 },
            { term: '3am wake up', views: 10 },
          ],
          Array.from({ length: 100 }, (_, i) => watching(i + 1)),
        ),
      })
      .where(eq(schema.projects.id, posted))
    await database
      .update(schema.projects)
      .set({
        youtubeVideoId: 'watched-2',
        videoInsights: insights([{ term: 'Why cant I sleep', views: 5 }], null),
      })
      .where(eq(schema.projects.id, other))

    expect((await analytics.searchTermsFor(null, null)).slice(0, 2)).toEqual([
      { term: 'why cant i sleep', views: 35 },
      { term: '3am wake up', views: 10 },
    ])
    const lessons = await analytics.retentionLessons(null, null, 'landscape')
    expect(lessons).toHaveLength(1)
    expect(lessons[0]).toMatch(
      /91% still watching at 0:30\. Most left at 0:30 \("A long boring list\.", 20% left\)/,
    )
    expect(await analytics.retentionLessons(null, null, 'portrait')).toEqual([])

    // The script writer gets the lessons, the idea writer the searches.
    const next = await newProject()
    vi.mocked(ai.writeScript).mockResolvedValueOnce({
      title: 'Next',
      script: 'A brand new script for the channel.',
    })
    await drafting.writeProjectScript(next)
    expect(vi.mocked(ai.writeScript).mock.lastCall?.[0].lessons).toEqual(lessons)
    vi.mocked(ai.generateIdeas).mockResolvedValueOnce([])
    await drafting.addIdeas({ count: 1 })
    expect(vi.mocked(ai.generateIdeas).mock.lastCall?.[0].searchTerms?.[0]).toBe('why cant i sleep')
  })
})

describe('videos breaking out in the niche', () => {
  const found = (id: string, views: number, channelAverage: number, channelId = `UC-${id}`) => ({
    id,
    title: `Video ${id}`,
    channelId,
    channelTitle: `Channel ${id}`,
    publishedAt: '2026-10-20T12:00:00Z',
    thumbnail: null,
    views,
    seconds: 240,
    channelAverage,
    channelSubscribers: 1000,
  })

  it('searches, keeps the breakouts with their status, and turns one into an idea', async () => {
    const database = await db()
    if (!(await connections.defaultChannel())) {
      await database.insert(schema.channels).values({
        id: 'breakout-channel',
        youtubeId: 'UC-own',
        title: 'Own',
        refreshToken: 't',
        isDefault: true,
      })
    }
    const own = (await connections.defaultChannel())?.youtubeId ?? 'UC-own'
    // The search itself is stubbed; the client just needs to be made.
    vi.stubEnv('GOOGLE_CLIENT_ID', 'id')
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'secret')
    const settings = await settingsModule.getSettings()
    await settingsModule.saveSettings({
      ...settings,
      breakouts: { queries: ['sleep science'], scannedAt: null },
    })
    vi.mocked(google.searchRecentVideos).mockResolvedValueOnce([
      found('b1', 90_000, 6_000),
      found('b2', 9_000, 8_000),
      found('b3', 4_000, 100),
      found('b4', 500_000, 1_000, own),
    ])
    expect(await breakoutsModule.scanBreakouts()).toBe(1)
    expect(vi.mocked(google.searchRecentVideos).mock.lastCall?.[1]).toBe('sleep science')
    const first = await (
      await breakoutsRoute.GET(new Request('http://localhost/api/breakouts'), undefined)
    ).json()
    expect(first.queries).toEqual(['sleep science'])
    expect(first.scannedAt).toBeTruthy()
    expect(first.breakouts.map((b: { id: string; score: number }) => [b.id, b.score])).toEqual([['b1', 15]])

    // Found again: new numbers, the same status, nothing new.
    await breakoutsModule.setBreakoutStatus('b1', 'dismissed')
    vi.mocked(google.searchRecentVideos).mockResolvedValueOnce([found('b1', 120_000, 6_000)])
    expect(await breakoutsModule.scanBreakouts()).toBe(0)
    const [again] = await breakoutsModule.listBreakouts()
    expect(again).toMatchObject({ status: 'dismissed', views: 120_000, score: 20 })
    // Searched this week already.
    expect(await breakoutsModule.scanDueBreakouts()).toBeNull()

    // Without Gemini the idea keeps the video's title as a starting point.
    vi.stubEnv('GEMINI_API_KEY', '')
    try {
      const ideaId = await breakoutsModule.ideaFromBreakoutRow('b1')
      const [idea] = await database.select().from(schema.ideas).where(eq(schema.ideas.id, ideaId))
      expect(idea).toMatchObject({ title: 'Video b1', status: 'new' })
      expect(idea.angle).toMatch(/120,000 views on a channel that usually gets 6,000/)
      expect((await breakoutsModule.listBreakouts())[0]).toMatchObject({ status: 'used', ideaId })
      // Asking twice gives the same idea.
      expect(await breakoutsModule.ideaFromBreakoutRow('b1')).toBe(ideaId)
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('titles and descriptions in other languages', () => {
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) })
  const post = (body: unknown) =>
    new Request('http://localhost/api', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

  it('keeps the languages and the translations, and asks for a title and languages first', async () => {
    const settings = await settingsModule.getSettings()
    await settingsModule.saveSettings({ ...settings, defaults: { ...settings.defaults, translateTo: [] } })
    const id = await newProject()
    const noTitle = await translateRoute.POST(post({}), ctx(id))
    expect(noTitle.status).toBe(400)
    expect((await noTitle.json()).error).toMatch(/title/)

    const project = await projects.getProjectRow(id)
    const translations = [{ language: 'es', title: 'Pulpos', description: 'Hola', basis: 'abc' }]
    const saved = await projectRoute.PATCH(
      new Request('http://localhost/api', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ post: { ...project.post, title: 'Octopuses', translations } }),
      }),
      ctx(id),
    )
    expect(saved.status).toBe(200)
    expect((await projects.getProjectRow(id)).post.translations).toEqual(translations)
    const noLanguages = await translateRoute.POST(post({}), ctx(id))
    expect(noLanguages.status).toBe(400)
    expect((await noLanguages.json()).error).toMatch(/Settings/)

    // Settings saved by an older version have no languages yet.
    const put = await settingsRoute.PUT(
      new Request('http://localhost/api/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...settings, defaults: { ...settings.defaults, translateTo: ['es', 'pt'] } }),
      }),
      undefined,
    )
    expect(put.status).toBe(200)
    expect((await settingsModule.getSettings()).defaults.translateTo).toEqual(['es', 'pt'])
  })

  it('adds subtitles in those languages unless turned off, also for settings saved before the switch', async () => {
    const settings = await settingsModule.getSettings()
    expect(settings.defaults.translatedSubtitles).toBe(true)
    const save = (defaults: Record<string, unknown>) =>
      settingsRoute.PUT(
        new Request('http://localhost/api/settings', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...settings, defaults }),
        }),
        undefined,
      )
    expect((await save({ ...settings.defaults, translatedSubtitles: false })).status).toBe(200)
    expect((await settingsModule.getSettings()).defaults.translatedSubtitles).toBe(false)
    const { translatedSubtitles: _, ...older } = settings.defaults
    expect((await save(older)).status).toBe(200)
    expect((await settingsModule.getSettings()).defaults.translatedSubtitles).toBe(true)
  })
})

describe('a channel set up to grow and earn', () => {
  it('keeps the content pillars and script rules, and every new script follows the rules', async () => {
    const settings = await settingsModule.getSettings()
    const niche = {
      ...settings.niche,
      audience: 'US adults 18–34 who love weird science and watch Kurzgesagt',
      pillars: ['Sleep myths tested: one myth checked against the science', 'Weird dreams explained'],
      rules: ['Hook in the first 10 seconds', 'Take a side: every video has an opinion'],
    }
    const put = await settingsRoute.PUT(
      new Request('http://localhost/api/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...settings, niche }),
      }),
      undefined,
    )
    expect(put.status).toBe(200)
    const saved = await settingsModule.getSettings()
    expect(saved.niche.pillars).toEqual(niche.pillars)
    expect(saved.niche.rules).toEqual(niche.rules)

    const id = await newProject()
    vi.mocked(ai.writeScript).mockResolvedValueOnce({
      title: 'Dreams',
      script: 'A script about dreams, well told.',
    })
    await drafting.writeProjectScript(id)
    expect(vi.mocked(ai.writeScript).mock.lastCall?.[0].rules).toEqual(niche.rules)
    vi.mocked(ai.generateIdeas).mockResolvedValueOnce([])
    await drafting.addIdeas({ count: 1 })
    expect(vi.mocked(ai.generateIdeas).mock.lastCall?.[0].pillars).toEqual(niche.pillars)
  })

  it('asks for a connected channel before tracking the road to monetization', async () => {
    const database = await db()
    const channels = await database.select().from(schema.channels)
    await database.delete(schema.channels)
    try {
      const response = await monetizationRoute.GET(
        new Request('http://localhost/api/channel/monetization'),
        undefined,
      )
      expect(response.status).toBe(400)
      expect((await response.json()).error).toMatch(/Connect YouTube/)
    } finally {
      if (channels.length) await database.insert(schema.channels).values(channels)
    }
  })
})

/** A request from a page that reads the answer as Gemini writes it (lib/stream.ts). */
const live = (body: unknown = {}, url = 'http://localhost/api') =>
  new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/x-ndjson' },
    body: JSON.stringify(body),
  })

/** A streamed answer's events, one per line. */
const eventsOf = async (response: Response) => {
  expect(response.headers.get('content-type')).toContain('application/x-ndjson')
  return (await response.text())
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

describe('AI answers sent as Gemini writes them', () => {
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) })
  /** The AI work recorded last. */
  const lastTask = async () => {
    const database = await db()
    return (await database.select().from(schema.tasks).orderBy(schema.tasks.createdAt)).at(-1)
  }
  beforeEach(() => {
    vi.stubEnv('GEMINI_API_KEY', 'test-key')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('sends the script doctor’s edits as they are written, then the whole review', async () => {
    const id = await newProject()
    await projects.updateProject(id, { script: 'Look at you. Coffee blocks sleep for hours.' })
    const edit = {
      original: 'Look at you.',
      suggestion: 'Look at you, goblin.',
      kind: 'funnier' as const,
      why: 'Sharper.',
    }
    vi.mocked(ai.reviewScript).mockImplementationOnce(async (input, events) => {
      expect(input.script).toBe('Look at you. Coffee blocks sleep for hours.')
      events?.onThought?.('Checking the sleep science')
      events?.onPartial?.({ edits: [edit], claims: [] })
      events?.onRestart?.()
      events?.onPartial?.({ edits: [edit], claims: [] })
      return { edits: [edit], claims: [] }
    })
    const events = await eventsOf(await reviewRoute.POST(live(), ctx(id)))
    expect(events).toEqual([
      { type: 'thinking', text: 'Checking the sleep science' },
      { type: 'partial', data: { edits: [edit], claims: [] } },
      { type: 'restart' },
      { type: 'partial', data: { edits: [edit], claims: [] } },
      { type: 'done', data: { edits: [edit], claims: [] } },
    ])
  })

  it('ends with the error when Gemini fails, and answers as before when not asked to stream', async () => {
    const id = await newProject()
    await projects.updateProject(id, { script: 'Look at you. Coffee blocks sleep for hours.' })
    vi.mocked(ai.checkHook).mockRejectedValueOnce(
      new ai.AiError('Gemini is busy right now. Try again in a minute.', 'busy'),
    )
    expect(await eventsOf(await hookRoute.POST(live(), ctx(id)))).toEqual([
      { type: 'error', error: 'Gemini is busy right now. Try again in a minute.', code: 'busy' },
    ])

    // The packaging notes, streamed in the shape of the whole answer.
    const notes = [
      { level: 'fix' as const, text: 'The title promises a fix.' },
      { level: 'good' as const, text: 'The thumbnail works.' },
    ]
    vi.mocked(ai.reviewPackaging).mockImplementation(async (_input, events) => {
      events?.onPartial?.(notes.slice(0, 1))
      return notes
    })
    expect(await eventsOf(await packagingRoute.POST(live(), ctx(id)))).toEqual([
      { type: 'partial', data: { notes: notes.slice(0, 1) } },
      { type: 'done', data: { notes } },
    ])
    // Not asked to stream: one JSON answer, as before, and Gemini isn't streamed either.
    const plain = await packagingRoute.POST(
      new Request('http://localhost/api', { method: 'POST', body: '{}' }),
      ctx(id),
    )
    expect(plain.headers.get('content-type')).toContain('application/json')
    expect(await plain.json()).toEqual({ notes })
    expect(vi.mocked(ai.reviewPackaging).mock.lastCall?.[1]).toBeUndefined()
    vi.mocked(ai.reviewPackaging).mockReset()

    // A problem found before Gemini starts answers as usual, with its status.
    const empty = await newProject()
    const refused = await reviewRoute.POST(live(), ctx(empty))
    expect(refused.status).toBe(400)
    expect((await refused.json()).error).toMatch(/script/)
  })

  it('sends new ideas as they are written, then the backlog with them in', async () => {
    vi.mocked(ai.generateIdeas).mockImplementationOnce(async (input, events) => {
      expect(input.niche).toContain('Deep sea')
      events?.onPartial?.([{ title: 'Octopus dreams', angle: 'A' }])
      return [
        { title: 'Octopus dreams', angle: 'A' },
        { title: 'Squid ink, explained', angle: 'B' },
      ]
    })
    const events = await eventsOf(await ideasRoute.POST(live({ niche: 'Deep sea' }), undefined))
    expect(events.map((e) => e.type)).toEqual(['partial', 'done'])
    expect(events[0].data).toEqual({ ideas: [{ title: 'Octopus dreams', angle: 'A' }] })
    const titles = events[1].data.map((idea: { title: string }) => idea.title)
    expect(titles).toEqual(expect.arrayContaining(['Octopus dreams', 'Squid ink, explained']))
  })

  const scene = (narration: string) => ({
    narration,
    visual: `Picture: ${narration}`,
    imagePrompt: '',
    characters: [],
    shot: '',
    motion: 'zoom-in' as const,
    onScreenText: '',
    transition: 'cut' as const,
    accent: 'none' as const,
    accentWord: '',
    notes: '',
  })

  it('sends the storyboard as its scenes are written, keeping the old scenes until the new ones are saved', async () => {
    const id = await newProject()
    await projects.updateProject(id, { script: 'One. Two. Three.' })
    await projects.replaceScenes(id, [{ start: 0, end: 3, narration: 'Old scene.' }])
    let during: string[] = []
    vi.mocked(ai.splitScript).mockImplementationOnce(async (_input, events) => {
      events?.onPartial?.([scene('One.')])
      events?.onPartial?.([scene('One.'), scene('Two.')])
      // A part Gemini started over: its scenes go.
      events?.onPartial?.([scene('One.')])
      events?.onPartial?.([scene('One.'), scene('Two!'), scene('Three.')])
      during = (await projects.getScenes(id)).map((s) => s.narration)
      return [scene('One.'), scene('Two!'), scene('Three.')]
    })
    const events = await eventsOf(await scenesRoute.POST(live(), ctx(id)))
    expect(during).toEqual(['Old scene.'])
    // Only what changed, from where it changed.
    expect(
      events
        .slice(0, 4)
        .map((e) => [e.type, e.data.from, e.data.items.map((s: { narration: string }) => s.narration)]),
    ).toEqual([
      ['partial', 0, ['One.']],
      ['partial', 1, ['Two.']],
      ['partial', 1, []],
      ['partial', 1, ['Two!', 'Three.']],
    ])
    expect(events[4].type).toBe('done')
    expect(events[4].data.scenes.map((s: { narration: string }) => s.narration)).toEqual([
      'One.',
      'Two!',
      'Three.',
    ])
    expect(await lastTask()).toMatchObject({ kind: 'scenes', status: 'done' })
  })

  it('goes on with a long storyboard in the background when it runs out of time, from the parts done', async () => {
    const id = await newProject()
    const database = await db()
    await database.delete(schema.tasks)
    later.length = 0
    // The run the queue starts next, as the app's own call: answered, and run below by hand.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 202 })),
    )
    // Three storyboard parts of 200 words each.
    const parts = ['one', 'two', 'three'].map((w) => `${Array.from({ length: 200 }, () => w).join(' ')}.`)
    await projects.updateProject(id, { script: parts.join('\n\n') })
    const split = vi.mocked(ai.splitScript)
    /** Which parts each run was handed from the runs before it. */
    const handed: boolean[][] = []
    /** One run of the storyboard: Gemini gets `fits` more parts done before the time runs out. */
    const runFitting = (fits: number) =>
      split.mockImplementationOnce(async (_input, _events, progress) => {
        const kept = parts.map((part) => progress?.kept?.(part))
        handed.push(kept.map(Boolean))
        const scenes: Awaited<ReturnType<typeof ai.splitScript>> = []
        for (const [i, part] of parts.entries()) {
          let done = kept[i]
          if (!done) {
            if (fits-- <= 0) {
              throw new ai.AiError(
                'Gemini ran out of time: a request may take 4½ minutes at most.',
                'timeout',
              )
            }
            done = [scene(`Part ${i + 1}.`)]
          }
          progress?.onPart?.(part, done)
          scenes.push(...done)
        }
        return scenes
      })
    const scenesTasks = () =>
      database
        .select()
        .from(schema.tasks)
        .where(eq(schema.tasks.projectId, id))
        .orderBy(schema.tasks.createdAt)
    try {
      // The page's request gets the first part done: the rest goes on in the background.
      runFitting(1)
      const first = await eventsOf(await scenesRoute.POST(live(), ctx(id)))
      expect(first.at(-1)).toMatchObject({ type: 'done', data: { continuing: true } })
      expect(first.at(-1).data.tasks).toContainEqual(
        expect.objectContaining({ kind: 'scenes', status: 'queued' }),
      )
      expect(await projects.getScenes(id)).toEqual([])
      expect(later).toHaveLength(1)
      const [queued] = (await scenesTasks()).filter((t) => t.status === 'queued')
      expect(queued.input.storyboard?.parts.map((p) => p.text)).toEqual([parts[0]])
      // While it goes on, the page's button is refused.
      expect((await scenesRoute.POST(live(), ctx(id))).status).toBe(400)

      // Its run gets one more done and runs out of time again: it queues the next run itself.
      runFitting(1)
      await taskRunner.runNextTask('http://localhost')
      // That run gets nothing more done: it stops, and keeps what's done for trying again.
      runFitting(0)
      await taskRunner.runNextTask('http://localhost')
      const runs = await scenesTasks()
      expect(runs.map((t) => [t.inline, t.status])).toEqual([
        [true, 'done'],
        [false, 'done'],
        [false, 'failed'],
      ])
      expect(runs[2].error).toBe(
        'Gemini ran out of time on this long script: 2 of 3 parts are storyboarded and kept, and trying again goes on from there.',
      )
      expect(await taskRunner.runNextTask('http://localhost')).toBeNull()

      // Trying again from the page asks for the last part only, and saves all the scenes.
      runFitting(1)
      const done = await eventsOf(await scenesRoute.POST(live(), ctx(id)))
      expect(done.at(-1).type).toBe('done')
      expect(done.at(-1).data.continuing).toBeUndefined()
      expect((await projects.getScenes(id)).map((s) => s.narration)).toEqual([
        'Part 1.',
        'Part 2.',
        'Part 3.',
      ])
      // Done: a later try starts from nothing.
      runFitting(3)
      await eventsOf(await scenesRoute.POST(live(), ctx(id)))
      expect(handed).toEqual([
        [false, false, false],
        [true, false, false],
        [true, true, false],
        [true, true, false],
        [false, false, false],
      ])
    } finally {
      later.length = 0
      vi.unstubAllGlobals()
    }
  })

  it('keeps the parts of a long storyboard for trying again when other settings or trouble stop it', async () => {
    const id = await newProject()
    const [first, second] = ['one', 'two'].map((w) => `${Array.from({ length: 200 }, () => w).join(' ')}.`)
    await projects.updateProject(id, { script: `${first}\n\n${second}` })
    const split = vi.mocked(ai.splitScript)
    const handed: (Awaited<ReturnType<typeof ai.splitScript>> | undefined)[][] = []
    // Gemini gets the first part done, then is overloaded: not a matter of time, so no going on.
    split.mockImplementationOnce(async (_input, _events, progress) => {
      handed.push([progress?.kept?.(first), progress?.kept?.(second)])
      progress?.onPart?.(first, [scene('One.')])
      throw new ai.AiError('Gemini is overloaded right now. Try again in a minute.', 'busy')
    })
    expect(await eventsOf(await scenesRoute.POST(live(), ctx(id)))).toEqual([
      {
        type: 'error',
        code: 'busy',
        error:
          'Gemini is overloaded right now. Try again in a minute. 1 of 2 parts are storyboarded and kept, and trying again goes on from there.',
      },
    ])
    expect(await lastTask()).toMatchObject({
      kind: 'scenes',
      status: 'failed',
      result: { storyboard: { parts: [{ text: first, scenes: [scene('One.')] }] } },
    })
    // With other settings the kept parts don't fit, and Gemini starts over.
    await projects.updateProject(id, { pace: 5 })
    split.mockImplementationOnce(async (_input, _events, progress) => {
      handed.push([progress?.kept?.(first), progress?.kept?.(second)])
      return [scene('One.'), scene('Two.')]
    })
    await eventsOf(await scenesRoute.POST(live(), ctx(id)))
    expect(handed).toEqual([
      [undefined, undefined],
      [undefined, undefined],
    ])
  })

  it('sends the scenes of Write with AI as they are storyboarded, from nothing after a restart', async () => {
    const id = await newProject()
    vi.mocked(ai.draftScript).mockImplementationOnce(async (_brief, _board, events) => {
      events?.onScenes?.([scene('One.')])
      events?.onRestart?.()
      events?.onScenes?.([scene('Uno.')])
      events?.onScenes?.([scene('Uno.'), scene('Dos.')])
      return {
        title: 'T',
        script: 'Uno. Dos.',
        scenes: [scene('Uno.'), scene('Dos.')],
        storyboardError: null,
      }
    })
    const events = await eventsOf(await draftRoute.POST(live({ notes: '' }), ctx(id)))
    expect(
      events
        .filter((e) => e.type === 'scenes' || e.type === 'restart')
        .map((e) =>
          e.type === 'restart' ? 'restart' : [e.from, e.items.map((s: { narration: string }) => s.narration)],
        ),
    ).toEqual([[0, ['One.']], 'restart', [0, ['Uno.']], [1, ['Dos.']]])
    expect(events.at(-1).type).toBe('done')
  })

  it('saves each scene’s background as soon as it is picked, and ends as the whole answer would', async () => {
    const backgroundId = crypto.randomUUID()
    const file = await putFile(`library/backgrounds/${backgroundId}/beach.png`, Buffer.from('b'), 'image/png')
    const beach = await (
      await backgroundsRoute.POST(
        new Request('http://localhost/api', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: backgroundId, name: 'Sunny beach', ...file }),
        }),
        undefined,
      )
    ).json()
    const id = await newProject()
    await projects.replaceScenes(id, [
      { start: 0, end: 3, narration: 'At the beach.' },
      { start: 3, end: 6, narration: 'Still there.' },
      { start: 6, end: 9, narration: 'Back home.' },
    ])
    const [first, second, third] = await projects.getScenes(id)
    const onBeach = { background: 'sunny beach', character: '', pose: '', side: 'center' as const }
    const none = { background: '', character: '', pose: '', side: 'center' as const }
    pickSceneLayers.mockImplementationOnce(async (_input, events) => {
      events?.onPartial?.([onBeach, null, null])
      // Saved before Gemini has written the rest.
      await vi.waitFor(async () =>
        expect((await projects.getScenes(id))[0].layer?.background).toBe('Sunny beach'),
      )
      events?.onPartial?.([onBeach, onBeach, null])
      await vi.waitFor(async () => expect((await projects.getScenes(id))[1].layer).not.toBeNull())
      // The whole answer, after a retry, has nothing for the second scene and the beach for the third.
      return [onBeach, none, onBeach]
    })
    const events = await eventsOf(await composeRoute.POST(live({}), ctx(id)))
    const partials = events.filter((e) => e.type === 'partial').map((e) => e.data.scenes)
    expect(partials[0]).toEqual([
      { id: first.id, layer: expect.objectContaining({ backgroundUrl: beach.url }) },
    ])
    // Each scene as it's saved, then the second one put back as the whole answer has it.
    expect(partials.map((p: { id: string }[]) => p.map((s) => s.id))).toEqual([
      [first.id],
      [second.id],
      [second.id],
      [third.id],
    ])
    expect(events.at(-1).type).toBe('done')
    const after = await projects.getScenes(id)
    expect(after.map((s) => s.layer?.background ?? null)).toEqual(['Sunny beach', null, 'Sunny beach'])
    expect(after.find((s) => s.id === third.id)?.layer).toMatchObject({
      backgroundUrl: beach.url,
      side: 'center',
    })
    expect(await lastTask()).toMatchObject({ kind: 'compose', status: 'done' })
  })

  it('sends translations as each language is written, as the post they make', async () => {
    const id = await newProject()
    const project = await projects.getProjectRow(id)
    const kept = { language: 'es', title: 'Pulpos', description: 'Hola', basis: 'old' }
    await projects.updateProject(id, { post: { ...project.post, title: 'Octopuses', translations: [kept] } })
    const de = { language: 'de', title: 'Kraken', description: 'Hallo', basis: 'b' }
    const fr = { language: 'fr', title: 'Pieuvres', description: 'Salut', basis: 'b' }
    vi.mocked(ai.translatePost).mockImplementationOnce(async (input, events) => {
      expect(input.to).toEqual(['de', 'fr'])
      events?.onPartial?.([fr])
      return [de, fr]
    })
    const events = await eventsOf(await translateRoute.POST(live({ languages: ['de', 'fr'] }), ctx(id)))
    expect(events.map((e) => e.type)).toEqual(['partial', 'done'])
    expect(events[0].data.translations).toEqual([kept, fr])
    expect(events[1].data.translations).toEqual([kept, de, fr])
    expect((await projects.getProjectRow(id)).post.translations).toEqual([kept, de, fr])
    expect(await lastTask()).toMatchObject({ kind: 'translate', status: 'done' })
  })

  it('sends pose suggestions one by one', async () => {
    const created = await (
      await libraryRoute.POST(
        new Request('http://localhost/api', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Moss', description: 'A frog' }),
        }),
        undefined,
      )
    ).json()
    const shocked = { name: 'shocked', why: 'Twists.', prompt: 'Moss, shocked.' }
    const sleepy = { name: 'sleepy', why: 'Night.', prompt: 'Moss, sleepy.' }
    suggestPoses.mockImplementationOnce(async (_input, events) => {
      events?.onPartial?.([shocked])
      return [shocked, sleepy]
    })
    const events = await eventsOf(
      await suggestPosesRoute.POST(live(), { params: Promise.resolve({ id: created.id }) }),
    )
    expect(events).toEqual([
      { type: 'partial', data: { suggestions: [shocked] } },
      { type: 'done', data: { suggestions: [shocked, sleepy] } },
    ])
  })
})

describe('the script doctor', () => {
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) })
  const post = (body?: unknown) =>
    new Request('http://localhost/api', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })

  it('puts an accepted suggestion in the script and in the scenes that hold it', async () => {
    const id = await newProject()
    await projects.updateProject(id, {
      script: 'Look at you right now,\nscrolling in the dark like a goblin. Bro, you do not need an app.',
    })
    await projects.replaceScenes(id, [
      { start: 0, end: 4, narration: 'Look at you right now, scrolling in the dark like a goblin.' },
      { start: 4, end: 7, narration: 'Bro, you do not need an app.' },
    ])
    const response = await scriptEditRoute.POST(
      post({ original: 'right now, scrolling in the dark', replacement: 'doom-scrolling at 2 AM' }),
      ctx(id),
    )
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.edit).toEqual({ script: true, scenes: [1] })
    expect(body.project.script).toBe(
      'Look at you doom-scrolling at 2 AM like a goblin. Bro, you do not need an app.',
    )
    expect(body.scenes[0].narration).toBe('Look at you doom-scrolling at 2 AM like a goblin.')
    expect(body.scenes[1].narration).toBe('Bro, you do not need an app.')

    // A cut leaves no double space or stray space before a comma.
    const cut = await (
      await scriptEditRoute.POST(post({ original: 'Bro,', replacement: '' }), ctx(id))
    ).json()
    expect(cut.scenes[1].narration).toBe('you do not need an app.')
    expect(cut.project.script).toBe(
      'Look at you doom-scrolling at 2 AM like a goblin. you do not need an app.',
    )

    // Words spanning two scenes change in the script only.
    const across = await (
      await scriptEditRoute.POST(post({ original: 'goblin. you do', replacement: 'goblin. You do' }), ctx(id))
    ).json()
    expect(across.edit).toEqual({ script: true, scenes: [] })

    const gone = await scriptEditRoute.POST(
      post({ original: 'not in the script', replacement: 'x' }),
      ctx(id),
    )
    expect(gone.status).toBe(400)
    expect((await gone.json()).error).toMatch(/no longer in the script/)
  })

  it('needs a script to review, and keeps the altered-content label of a post', async () => {
    const id = await newProject()
    const empty = await reviewRoute.POST(post(), ctx(id))
    expect(empty.status).toBe(400)
    expect((await empty.json()).error).toMatch(/script/)

    const project = await projects.getProjectRow(id)
    const saved = await projectRoute.PATCH(
      new Request('http://localhost/api', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ post: { ...project.post, syntheticMedia: true } }),
      }),
      ctx(id),
    )
    expect(saved.status).toBe(200)
    expect((await projects.getProjectRow(id)).post.syntheticMedia).toBe(true)
  })
})

describe('testing the worker', () => {
  const checkRow = async (id: string) => {
    const database = await db()
    const [row] = await database.select().from(schema.workerChecks).where(eq(schema.workerChecks.id, id))
    return row
  }

  it('hands the check to GitHub like a job, and records what the worker reports', async () => {
    process.env.GITHUB_DISPATCH_TOKEN = 'token'
    process.env.GITHUB_REPO = 'me/cutroom'
    process.env.WORKER_SECRET = 'secret'
    try {
      const fetchMock = vi.fn(
        async (_url: string, _init?: RequestInit) => new Response(null, { status: 204 }),
      )
      vi.stubGlobal('fetch', fetchMock)
      const check = await workerCheck.startCheck()
      expect(check.status).toBe('queued')
      expect(check.runsUrl).toBe('https://github.com/me/cutroom/actions/workflows/worker.yml')
      const [, init] = fetchMock.mock.calls[0]
      expect(JSON.parse(init?.body as string)).toEqual({
        ref: 'main',
        inputs: { job_id: `check-${check.id}` },
      })
      // Asking again while it runs gives the same check, not a second run.
      expect((await workerCheck.startCheck()).id).toBe(check.id)
      expect(fetchMock).toHaveBeenCalledTimes(1)

      const request = new Request('http://localhost/api/worker/checks/x')
      const payload = await workerCheck.checkPayload(check.id, request)
      expect(payload).toMatchObject({ id: check.id, voiceProvider: 'gemini' })
      await workerCheck.applyCheckEvent(check.id, {
        type: 'info',
        info: { runner: 'GitHub Actions', os: 'Ubuntu 24.04.3 LTS', node: 'v24.11.1', ffmpeg: '6.1.1' },
      })
      await workerCheck.applyCheckEvent(check.id, {
        type: 'step',
        key: 'keys',
        status: 'done',
        detail: 'Gemini works',
      })
      await workerCheck.applyCheckEvent(check.id, {
        type: 'step',
        key: 'render',
        status: 'done',
        detail: 'Rendered',
      })
      const clip = await putFile(`checks/${check.id}/test-clip.mp4`, Buffer.from('mp4'), 'video/mp4')
      await workerCheck.applyCheckEvent(check.id, { type: 'clip', url: clip.url, seconds: 2 })
      const done = await workerCheck.applyCheckEvent(check.id, { type: 'finished' })
      expect(done.status).toBe('done')
      expect(done.clipUrl).toBe(clip.url)
      expect(done.steps.map((s) => [s.key, s.status])).toEqual([
        ['start', 'done'],
        ['keys', 'done'],
        ['render', 'done'],
        ['storage', 'done'],
      ])
      expect(done.steps[0].detail).toBe('GitHub Actions · Ubuntu 24.04.3 LTS · Node 24.11.1 · ffmpeg 6.1.1')
      // A finished check refuses more reports, so a late worker stops.
      await expect(workerCheck.applyCheckEvent(check.id, { type: 'finished' })).rejects.toThrow(
        /already finished/,
      )

      // The next check replaces it and deletes its clip.
      const next = await workerCheck.startCheck()
      expect(await checkRow(check.id)).toBeUndefined()
      expect(stored(keyOfUrl(clip.url))).toBe(false)
      expect(next.id).not.toBe(check.id)
    } finally {
      delete process.env.GITHUB_DISPATCH_TOKEN
      delete process.env.GITHUB_REPO
      delete process.env.WORKER_SECRET
    }
  })

  it('says why a run never started, or never reached Cutroom', async () => {
    process.env.GITHUB_DISPATCH_TOKEN = 'token'
    process.env.GITHUB_REPO = 'me/cutroom'
    process.env.WORKER_SECRET = 'secret'
    try {
      // The check left running by the test before.
      await (await db()).delete(schema.workerChecks)
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json({ message: 'Not Found' }, { status: 404 })),
      )
      const refused = await workerCheck.startCheck()
      expect(refused.status).toBe('failed')
      expect(refused.steps[0]).toMatchObject({
        status: 'failed',
        detail: 'GitHub answered HTTP 404: Not Found',
      })
      expect(refused.steps.slice(1).every((s) => s.status === 'skipped')).toBe(true)

      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      )
      const silent = await workerCheck.startCheck()
      const row = await checkRow(silent.id)
      // Within the wait it stays queued; after it, the check fails with what to look at.
      expect((await workerCheck.refreshCheck(row, Date.now() + 60_000)).status).toBe('queued')
      const late = await workerCheck.refreshCheck(row, Date.now() + 9 * 60_000)
      expect(late.status).toBe('failed')
      expect(late.error).toBe(workerCheck.noShowMessage('github'))
      expect(late.error).toMatch(/APP_URL or WORKER_SECRET/)
    } finally {
      delete process.env.GITHUB_DISPATCH_TOKEN
      delete process.env.GITHUB_REPO
      delete process.env.WORKER_SECRET
    }
  })

  it('catches a worker that saves to its own disk while Cutroom uses Vercel Blob', async () => {
    expect(await workerCheck.clipProblem('/api/files/checks/none/test-clip.mp4')).toMatch(
      /must share .data\/storage/,
    )
    process.env.BLOB_READ_WRITE_TOKEN = 'token'
    try {
      expect(await workerCheck.clipProblem('/api/files/checks/x/test-clip.mp4')).toMatch(
        /Add BLOB_READ_WRITE_TOKEN to the worker's secrets/,
      )
    } finally {
      delete process.env.BLOB_READ_WRITE_TOKEN
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 403 })),
    )
    expect(await workerCheck.clipProblem('https://x.public.blob.vercel-storage.com/c.mp4')).toBe(
      "Cutroom couldn't read the clip back: storage answered HTTP 403.",
    )
  })
})

describe('your hits', () => {
  const day = 86_400_000
  const channelId = 'hits-channel'
  let views = 0
  /** A video posted to the hits channel `age` days ago, with `count` views counted now. */
  async function posted(
    title: string,
    count: number,
    age: number,
    over: Partial<typeof schema.projects.$inferInsert> = {},
  ) {
    const id = await newProject()
    const database = await db()
    const project = await projects.getProjectRow(id)
    await database
      .update(schema.projects)
      .set({
        title,
        channelId,
        youtubeVideoId: `hit-video-${++views}`,
        status: 'published',
        post: { ...project.post, title, privacy: 'public' },
        stats: {
          views: count,
          likes: 0,
          comments: 0,
          watchMinutes: null,
          averageViewSeconds: null,
          averageViewPercent: 72,
          subscribersGained: null,
          publishedAt: new Date(Date.now() - age * day).toISOString(),
          fetchedAt: new Date().toISOString(),
        },
        ...over,
      })
      .where(eq(schema.projects.id, id))
    return id
  }

  const mine = new Set<string>()
  let hit = ''
  let steady = ''
  let short = ''

  beforeAll(async () => {
    const database = await db()
    await database
      .insert(schema.channels)
      .values({ id: channelId, youtubeId: 'UC-hits', title: 'Body Facts', refreshToken: 'r' })
    for (const [i, count] of [80, 90, 100, 110, 120].entries()) {
      mine.add(await posted(`Usual video ${i + 1}`, count, 40 + i * 10))
    }
    steady = await posted('Steady video', 150, 35)
    hit = await posted('Why you wake up at 3 AM', 900, 30)
    // Shorts are compared with Shorts (there are none to compare with), and an unlisted video
    // only gets views from its link: neither is a hit, nor part of the usual.
    short = await posted('A Short', 50_000, 30, { format: 'portrait' })
    const unlisted = await posted('Unlisted video', 50_000, 30)
    const project = await projects.getProjectRow(unlisted)
    await database
      .update(schema.projects)
      .set({ post: { ...project.post, privacy: 'unlisted' } })
      .where(eq(schema.projects.id, unlisted))
    for (const id of [steady, hit, short, unlisted]) mine.add(id)
  })

  const listHits = async () => {
    const response = await hitsRoute.GET(new Request('http://localhost/api/hits'), undefined)
    expect(response.status).toBe(200)
    const all: { id: string }[] = await response.json()
    return all.filter((h) => mine.has(h.id))
  }

  it("finds videos doing far better than their channel's usual, and tells you about each once", async () => {
    expect(await listHits()).toEqual([
      expect.objectContaining({
        id: hit,
        title: 'Why you wake up at 3 AM',
        format: 'landscape',
        channelTitle: 'Body Facts',
        views: 900,
        // The middle of the six others: 100 and 110.
        usual: 105,
        times: 8.6,
        foundAt: null,
      }),
    ])

    process.env.NOTIFY_DISCORD_WEBHOOK_URL = 'https://discord.test/webhook'
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{}'))
    vi.stubGlobal('fetch', fetchMock)
    const sent = () => fetchMock.mock.calls.map(([, init]) => JSON.parse(init?.body as string).content)
    try {
      expect(await hits.announceNewHits('https://app.test')).toMatch(/new hit/)
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
      expect(sent()[0]).toContain('Why you wake up at 3 AM')
      expect(sent()[0]).toContain('8.6 times')
      expect(sent()[0]).toContain('https://app.test/ideas#hits')
      expect((await listHits())[0]).toMatchObject({ id: hit, foundAt: expect.any(String) })

      // The next day: nothing new, nothing sent.
      expect(await hits.announceNewHits('https://app.test')).toBeNull()
      await new Promise((r) => setTimeout(r, 50))
      expect(fetchMock).toHaveBeenCalledTimes(1)

      // The steady video takes off too: a message about it alone.
      const database = await db()
      const project = await projects.getProjectRow(steady)
      await database
        .update(schema.projects)
        .set({ stats: { ...(project.stats as NonNullable<typeof project.stats>), views: 1_200 } })
        .where(eq(schema.projects.id, steady))
      expect(await hits.announceNewHits('https://app.test')).toMatch(/new hit/)
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
      expect(sent()[1]).toContain('Steady video')
      expect(sent()[1]).not.toContain('Why you wake up at 3 AM')
      expect((await listHits()).map((h) => h.id).sort()).toEqual([hit, steady].sort())

      // Turned off in Settings: still remembered as told, so turning it back on sends no backlog.
      const settings = await settingsModule.getSettings()
      await settingsModule.saveSettings({
        ...settings,
        notifications: { ...settings.notifications, hits: false },
      })
      const quiet = await posted('Quiet hit', 2_000, 30)
      mine.add(quiet)
      expect(await hits.announceNewHits('https://app.test')).toMatch(/new hit/)
      await new Promise((r) => setTimeout(r, 50))
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect((await projects.getProjectRow(quiet)).hitAt).toBeInstanceOf(Date)
      await settingsModule.saveSettings({
        ...settings,
        notifications: { ...settings.notifications, hits: true },
      })
    } finally {
      delete process.env.NOTIFY_DISCORD_WEBHOOK_URL
    }
  })

  it('has Gemini write follow-up ideas for a hit, one call per click, into the backlog', async () => {
    const followUp = (id: string) =>
      hitIdeasRoute.POST(new Request(`http://localhost/api/hits/${id}/ideas`, { method: 'POST' }), {
        params: Promise.resolve({ id }),
      })
    // The hit is an episode of a series: its follow-ups are the next episodes.
    const { id: seriesId } = await series.createSeriesFromProject(hit, 'Body clock', '')
    const database = await db()
    await database.insert(schema.ideas).values({ id: crypto.randomUUID(), title: 'Why naps make you groggy' })

    vi.stubEnv('GEMINI_API_KEY', '')
    try {
      const response = await followUp(hit)
      expect(response.status).toBe(400)
      expect((await response.json()).error).toMatch(/GEMINI_API_KEY/)
    } finally {
      vi.unstubAllEnvs()
    }
    vi.stubEnv('GEMINI_API_KEY', 'key')
    try {
      vi.mocked(ai.followUpIdeas).mockResolvedValueOnce([
        { title: 'Why you can’t fall back asleep', angle: 'The racing mind at 3 AM.' },
        { title: 'Why 4 AM feels different', angle: 'Body clocks.' },
      ])
      const response = await followUp(hit)
      expect(response.status).toBe(200)
      const added = await response.json()
      expect(added).toEqual([
        expect.objectContaining({
          title: 'Why you can’t fall back asleep',
          status: 'new',
          followUpOf: hit,
          seriesId,
        }),
        expect.objectContaining({ title: 'Why 4 AM feels different', followUpOf: hit }),
      ])
      expect(ai.followUpIdeas).toHaveBeenCalledTimes(1)
      const asked = vi.mocked(ai.followUpIdeas).mock.lastCall?.[0]
      expect(asked).toMatchObject({
        format: 'landscape',
        video: { title: 'Why you wake up at 3 AM', views: 900, watched: 72 },
      })
      expect(asked?.avoid).toEqual(
        expect.arrayContaining(['Why you wake up at 3 AM', 'Why naps make you groggy']),
      )
      // In the backlog with the other ideas.
      const ideas: { id: string; followUpOf: string | null }[] = await (
        await ideasRoute.GET(new Request('http://localhost/api/ideas'), undefined)
      ).json()
      expect(ideas.filter((i) => i.followUpOf === hit)).toHaveLength(2)

      // Only hits get follow-ups, and only videos that exist.
      expect((await followUp(short)).status).toBe(400)
      expect((await followUp('no-such-video')).status).toBe(404)
      expect(ai.followUpIdeas).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('sends follow-up ideas as they are written, then the ones added', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'key')
    try {
      vi.mocked(ai.followUpIdeas).mockImplementationOnce(async (_input, events) => {
        events?.onPartial?.([{ title: 'Why 5 AM is worse', angle: 'A.' }])
        return [
          { title: 'Why 5 AM is worse', angle: 'A.' },
          { title: 'Why alarms feel louder', angle: 'B.' },
        ]
      })
      const events = await eventsOf(
        await hitIdeasRoute.POST(live({}, `http://localhost/api/hits/${hit}/ideas`), {
          params: Promise.resolve({ id: hit }),
        }),
      )
      expect(events.map((e) => e.type)).toEqual(['partial', 'done'])
      expect(events[0].data).toEqual({ ideas: [{ title: 'Why 5 AM is worse', angle: 'A.' }] })
      expect(events[1].data).toEqual([
        expect.objectContaining({ title: 'Why 5 AM is worse', followUpOf: hit, status: 'new' }),
        expect.objectContaining({ title: 'Why alarms feel louder', followUpOf: hit }),
      ])
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('answering comments', () => {
  const day = 86_400_000
  const channelId = 'replies-channel'
  const ME = 'UC-replies'
  let fresh = ''
  let older = ''
  /** What YouTube has on each video, by its YouTube id. */
  const threads = new Map<string, CommentThread[]>()

  const thread = (id: string, minutesAgo: number, over: Partial<CommentThread> = {}): CommentThread => ({
    id,
    author: `@${id}`,
    authorChannelId: `UC-viewer-${id}`,
    text: `What about ${id}?`,
    likes: 0,
    publishedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    canReply: true,
    replies: 0,
    replyAuthors: [],
    ...over,
  })

  /** A video on the replies channel that went public `age` days ago. */
  async function video(
    youtubeVideoId: string,
    age: number,
    over: Partial<typeof schema.projects.$inferInsert> = {},
    post: Partial<PostDetails> = {},
  ) {
    const id = await newProject()
    const database = await db()
    const project = await projects.getProjectRow(id)
    await database
      .update(schema.projects)
      .set({
        title: `Video ${youtubeVideoId}`,
        topic: `All about ${youtubeVideoId}`,
        script: `The script of ${youtubeVideoId}.`,
        channelId,
        youtubeVideoId,
        status: 'published',
        scheduledAt: new Date(Date.now() - age * day),
        post: { ...project.post, title: `Video ${youtubeVideoId}`, privacy: 'public', ...post },
        ...over,
      })
      .where(eq(schema.projects.id, id))
    return id
  }

  const json = (body: unknown, method = 'POST') =>
    new Request('http://localhost/api/replies', {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  const ok = async (response: Response) => {
    expect(response.status).toBe(200)
    return response.json()
  }
  const list = async (): Promise<RepliesDTO> =>
    ok(await repliesRoute.GET(new Request(`http://localhost/api/replies?channel=${channelId}`), undefined))
  const check = async (): Promise<RepliesDTO> => ok(await repliesRoute.POST(json({ channelId }), undefined))
  const draft = (projectId: string) => draftRepliesRoute.POST(json({ projectId }), undefined)
  const send = async (replies: { id: string; text: string }[]): Promise<SentRepliesDTO> =>
    ok(await sendRepliesRoute.POST(json({ replies }), undefined))
  const patch = async (id: string, body: object) =>
    replyRoute.PATCH(json(body, 'PATCH'), { params: Promise.resolve({ id }) })
  const comments = (dto: RepliesDTO, projectId: string) =>
    dto.videos.find((v) => v.projectId === projectId)?.comments ?? []
  const ids = (dto: RepliesDTO, projectId: string) => comments(dto, projectId).map((c) => c.id)

  beforeAll(async () => {
    const database = await db()
    await database.insert(schema.channels).values([
      { id: channelId, youtubeId: ME, title: 'Body Facts Daily', refreshToken: 'r' },
      {
        id: 'replies-second',
        youtubeId: 'UC-replies-second',
        title: 'Body Facts Shorts',
        refreshToken: 'r2',
      },
    ])
    fresh = await video('fresh-video', 1)
    older = await video('older-video', 10)
    // Not read: out too long ago, not public, comments off, not out yet, another channel's.
    await video('old-video', 30)
    await video('unlisted-video', 1, {}, { privacy: 'unlisted' })
    await video('kids-video', 1, {}, { madeForKids: true })
    await video('upcoming-video', -2, { status: 'scheduled' })
    await video('other-channel-video', 1, { channelId: 'replies-second' })
    videoCommentThreads.mockImplementation(async (_client, videoId: string) => ({
      threads: threads.get(videoId) ?? [],
      complete: true,
    }))
    threadReplyAuthors.mockImplementation(async (_client, commentId: string) =>
      commentId === 'long-answered' ? ['UC-viewer-x', ME] : ['UC-viewer-x'],
    )
  })

  beforeEach(() => {
    vi.stubEnv('GOOGLE_CLIENT_ID', 'id')
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'secret')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('lists the comments still waiting for your reply on recent public videos, reading YouTube only when asked', async () => {
    videoCommentThreads.mockClear()
    expect(await list()).toMatchObject({ channelId, checkedAt: null, videos: [] })
    expect(videoCommentThreads).not.toHaveBeenCalled()

    // Viewers' channels (other tests connect channels with short ids like UC-a).
    const others = ['UC-viewer-a', 'UC-viewer-b', 'UC-viewer-c', 'UC-viewer-d', 'UC-viewer-e']
    threads.set('fresh-video', [
      thread('first', 120, { text: 'Is it really the liver?' }),
      thread('own', 110, { authorChannelId: ME }),
      thread('answered', 100, { replies: 1, replyAuthors: [ME] }),
      // Your other channel is you too.
      thread('from-second', 90, { authorChannelId: 'UC-replies-second' }),
      // YouTube sends a few replies with a thread: the rest are read when none of those are yours.
      thread('long-answered', 80, { replies: 8, replyAuthors: others }),
      thread('long-waiting', 70, { replies: 8, replyAuthors: others }),
      thread('closed', 60, { canReply: false }),
      thread('second', 50, { text: 'Great video!' }),
    ])
    threads.set('older-video', [thread('older', 3000)])
    for (const name of ['old', 'unlisted', 'kids', 'upcoming', 'other-channel']) {
      threads.set(`${name}-video`, [thread(`on-${name}`, 60)])
    }

    const checked = await check()
    expect(checked.checkedAt).toEqual(expect.any(String))
    // The newest video first; on each, the comment waiting longest first.
    expect(checked.videos.map((v) => v.projectId)).toEqual([fresh, older])
    expect(ids(checked, fresh)).toEqual(['first', 'long-waiting', 'second'])
    expect(comments(checked, fresh)[0]).toMatchObject({
      author: '@first',
      text: 'Is it really the liver?',
      status: 'waiting',
      draft: null,
    })
    expect(ids(checked, older)).toEqual(['older'])
    // One call per recent public video of this channel, and the rest of a thread only when needed.
    expect(videoCommentThreads.mock.calls.map((call) => call[1])).toEqual(['fresh-video', 'older-video'])
    expect(threadReplyAuthors.mock.calls.map((call) => call[1]).sort()).toEqual([
      'long-answered',
      'long-waiting',
    ])

    // A reload shows the same without asking YouTube again.
    expect(await list()).toEqual(checked)
    expect(videoCommentThreads).toHaveBeenCalledTimes(2)
  })

  it('drafts a video’s replies in one Gemini call when asked, and keeps them so none is drafted twice', async () => {
    const drafter = vi.mocked(ai.draftReplies)
    drafter.mockClear()
    const before = await settingsModule.getSettings()
    await settingsModule.saveSettings({
      ...before,
      niche: { ...before.niche, narration: 'A sarcastic stick figure' },
    })
    try {
      vi.stubEnv('GEMINI_API_KEY', '')
      const refused = await draft(fresh)
      expect(refused.status).toBe(400)
      expect((await refused.json()).error).toMatch(/GEMINI_API_KEY/)
      expect(drafter).not.toHaveBeenCalled()

      vi.stubEnv('GEMINI_API_KEY', 'key')
      drafter.mockResolvedValueOnce([
        { reply: 'Partly! Your liver is on the night shift.' },
        { skip: 'Nothing to answer: it replies to someone else.' },
        { reply: 'Thank you!' },
      ])
      const drafted: RepliesDTO = await ok(await draft(fresh))
      expect(drafter).toHaveBeenCalledTimes(1)
      expect(drafter.mock.lastCall?.[0]).toMatchObject({
        channel: 'Body Facts Daily',
        narration: 'A sarcastic stick figure',
        video: {
          title: 'Video fresh-video',
          topic: 'All about fresh-video',
          script: 'The script of fresh-video.',
        },
        comments: [
          { author: '@first', text: 'Is it really the liver?' },
          { author: '@long-waiting', text: 'What about long-waiting?' },
          { author: '@second', text: 'Great video!' },
        ],
      })
      expect(comments(drafted, fresh)).toEqual([
        expect.objectContaining({
          id: 'first',
          status: 'waiting',
          draft: 'Partly! Your liver is on the night shift.',
        }),
        expect.objectContaining({
          id: 'long-waiting',
          status: 'skipped',
          draft: null,
          skipReason: 'Nothing to answer: it replies to someone else.',
        }),
        expect.objectContaining({ id: 'second', status: 'waiting', draft: 'Thank you!' }),
      ])
      // The other video waits for its own click.
      expect(comments(drafted, older)[0]).toMatchObject({ draft: null })

      // Clicked again, after a reload, or after reading YouTube again: kept, and no new Gemini call.
      expect(await ok(await draft(fresh))).toEqual(drafted)
      expect(await list()).toEqual(drafted)
      expect(comments(await check(), fresh)).toEqual(comments(drafted, fresh))
      expect(drafter).toHaveBeenCalledTimes(1)

      // A new comment: only it is drafted.
      threads.set('fresh-video', [
        ...(threads.get('fresh-video') ?? []),
        thread('third', 5, { text: 'Does coffee matter?' }),
      ])
      await check()
      // Read as it's written: each draft goes to the page as soon as Gemini has it.
      drafter.mockImplementationOnce(async (_input, events) => {
        events?.onPartial?.([{ reply: 'It does!' }])
        return [{ reply: 'It does!' }]
      })
      const events = await eventsOf(
        await draftRepliesRoute.POST(
          live({ projectId: fresh }, 'http://localhost/api/replies/draft'),
          undefined,
        ),
      )
      expect(events.map((e) => e.type)).toEqual(['partial', 'done'])
      expect(events[0].data).toEqual({
        comments: [{ id: 'third', status: 'waiting', draft: 'It does!', skipReason: null }],
      })
      const more: RepliesDTO = events[1].data
      expect(drafter.mock.lastCall?.[0].comments).toEqual([{ author: '@third', text: 'Does coffee matter?' }])
      expect(comments(more, fresh).find((c) => c.id === 'third')).toMatchObject({ draft: 'It does!' })
    } finally {
      await settingsModule.saveSettings(before)
    }
  })

  it('posts only the replies you approve, each under its own comment, a few per click', async () => {
    replyToComment.mockReset()
    replyToComment.mockImplementation(async (_client, parentId: string) => `${parentId}.reply`)
    // Your edit is kept for next time, and nothing goes out until you click.
    expect((await patch('first', { draft: 'Partly! Your liver works nights.' })).status).toBe(200)
    expect(comments(await list(), fresh)[0]).toMatchObject({ draft: 'Partly! Your liver works nights.' })
    expect(replyToComment).not.toHaveBeenCalled()

    // One reply, exactly as shown, as a reply in that comment's thread.
    const one = await send([{ id: 'first', text: '  Partly! Your liver works nights.  ' }])
    expect(replyToComment.mock.calls.map((call) => [call[1], call[2]])).toEqual([
      ['first', 'Partly! Your liver works nights.'],
    ])
    expect(one).toEqual({
      sent: [{ id: 'first', replyId: 'first.reply', text: 'Partly! Your liver works nights.' }],
      notes: [],
    })

    // Twelve approved at once: ten go out, and the message says why the other two wait.
    const many = Array.from({ length: 12 }, (_, i) => thread(`many-${i}`, 2000 - i))
    threads.set('older-video', [thread('older', 3000), ...many])
    await check()
    replyToComment.mockClear()
    const batch = await send(many.map((c) => ({ id: c.id, text: `Thanks, ${c.author}!` })))
    expect(replyToComment.mock.calls.map((call) => [call[1], call[2]])).toEqual(
      many.slice(0, 10).map((c) => [c.id, `Thanks, ${c.author}!`]),
    )
    expect(batch.sent).toHaveLength(10)
    expect(batch.notes.join(' ')).toMatch(/2 approved replies are left.*10 a click/)

    const after = await list()
    expect(
      comments(after, older)
        .filter((c) => c.status === 'replied')
        .map((c) => c.id),
    ).toEqual(many.slice(0, 10).map((c) => c.id))
    // Not sent, not posted: the drafts you didn't approve and the comment Gemini would skip.
    expect(comments(after, fresh).find((c) => c.id === 'second')).toMatchObject({
      status: 'waiting',
      draft: 'Thank you!',
    })
    expect(comments(after, fresh).find((c) => c.id === 'long-waiting')).toMatchObject({ status: 'skipped' })
    expect(comments(after, older).find((c) => c.id === 'older')).toMatchObject({ status: 'waiting' })

    // Never twice: not when sent again, nor when YouTube doesn't show the reply yet.
    replyToComment.mockClear()
    expect((await send([{ id: 'first', text: 'Again!' }])).sent).toEqual([])
    expect(replyToComment).not.toHaveBeenCalled()
    expect(comments(await check(), fresh).find((c) => c.id === 'first')).toMatchObject({
      status: 'replied',
      replyId: 'first.reply',
      draft: 'Partly! Your liver works nights.',
    })
    expect((await patch('first', { draft: 'Changed my mind' })).status).toBe(400)
    const gone = await send([{ id: 'deleted-comment', text: 'Hi!' }])
    expect(gone.sent).toEqual([])
    expect(gone.notes.join(' ')).toMatch(/1 comment is no longer listed/)
    expect(replyToComment).not.toHaveBeenCalled()

    // YouTube's quota runs out: it stops there and keeps your text for later.
    replyToComment.mockRejectedValueOnce(
      Object.assign(new Error('quota'), { errors: [{ reason: 'quotaExceeded' }] }),
    )
    const stopped = await send([
      { id: 'many-10', text: 'Thanks!' },
      { id: 'many-11', text: 'Thank you!' },
    ])
    expect(stopped.sent).toEqual([])
    expect(stopped.notes.join(' ')).toMatch(/quota/)
    expect(replyToComment).toHaveBeenCalledTimes(1)
    expect(comments(await list(), older).find((c) => c.id === 'many-10')).toMatchObject({
      status: 'waiting',
      draft: 'Thanks!',
    })

    // Skipping one yourself, and changing your mind about one Gemini would skip.
    expect(await ok(await patch('second', { status: 'skipped' }))).toMatchObject({
      status: 'skipped',
      skipReason: '',
    })
    expect(await ok(await patch('long-waiting', { status: 'waiting' }))).toMatchObject({ status: 'waiting' })
  })
})

describe('second-chance titles', () => {
  const day = 86_400_000
  const channelId = 'chance-channel'
  const description = 'Cats knead for comfort.'
  const A = 'Why cats knead'
  const B = 'The real reason cats knead'
  const options = [A, B, 'Your cat is making biscuits', 'Kneading, explained', 'Why cats push on you']
  const mine = new Set<string>()
  let slow = ''
  let fine = ''

  /** A video on the chance channel, public `age` days, with `views` counted now. */
  async function posted(
    youtubeVideoId: string,
    views: number,
    age: number,
    over: Partial<typeof schema.projects.$inferInsert> = {},
    post: Partial<PostDetails> = {},
  ) {
    const id = await newProject()
    const database = await db()
    const project = await projects.getProjectRow(id)
    await database
      .update(schema.projects)
      .set({
        title: `Video ${youtubeVideoId}`,
        channelId,
        youtubeVideoId,
        status: 'published',
        post: { ...project.post, title: `Video ${youtubeVideoId}`, privacy: 'public', ...post },
        stats: {
          views,
          likes: 0,
          comments: 0,
          watchMinutes: null,
          averageViewSeconds: null,
          averageViewPercent: 40,
          subscribersGained: null,
          publishedAt: new Date(Date.now() - age * day).toISOString(),
          fetchedAt: new Date().toISOString(),
        },
        ...over,
      })
      .where(eq(schema.projects.id, id))
    mine.add(id)
    return id
  }

  const ctx = (id: string) => ({ params: Promise.resolve({ id }) })
  const ok = async <T>(response: Response): Promise<T> => {
    expect(response.status).toBe(200)
    return response.json()
  }
  const listSlow = async () =>
    (
      await ok<SlowStarterDTO[]>(await slowStartersRoute.GET(new Request('http://localhost/api'), undefined))
    ).filter((s) => mine.has(s.id))
  const panel = async (id: string) =>
    ok<SecondChanceDTO>(await secondChanceRoute.GET(new Request('http://localhost/api'), ctx(id)))
  const change = (id: string, title: string) =>
    secondChanceRoute.POST(
      new Request('http://localhost/api', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title }),
      }),
      ctx(id),
    )

  beforeAll(async () => {
    const database = await db()
    await database
      .insert(schema.channels)
      .values({ id: channelId, youtubeId: 'UC-chance', title: 'Cat Facts', refreshToken: 'r' })
    for (const [i, views] of [280, 290, 300, 310, 320].entries()) {
      await posted(`chance-usual-${i}`, views, 40 + i * 10)
    }
    fine = await posted('chance-fine', 200, 15)
    slow = await posted(
      'chance-slow',
      20,
      12,
      {},
      {
        title: A,
        titleOptions: options,
        description,
        language: 'en',
        translations: [
          {
            language: 'es',
            title: 'Por qué los gatos amasan',
            description: 'Los gatos amasan.',
            basis: translationBasis(A, description),
          },
        ],
      },
    )
    // Not offered: an unlisted video only gets views from its link (nor is it part of the usual),
    // and a Short has no other Shorts to compare with.
    await posted('chance-unlisted', 1, 12, {}, { privacy: 'unlisted' })
    await posted('chance-short', 1, 12, { format: 'portrait' })
  })

  beforeEach(() => {
    vi.stubEnv('GOOGLE_CLIENT_ID', 'id')
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'secret')
    retitleVideo.mockReset()
    vi.mocked(ai.translateTitle).mockReset()
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('finds public videos off to a slow start from the stored stats, asking neither YouTube nor Gemini', async () => {
    vi.mocked(google.videoStatistics).mockClear()
    expect(await listSlow()).toEqual([
      {
        id: slow,
        title: A,
        format: 'landscape',
        youtubeVideoId: 'chance-slow',
        views: 20,
        // The middle of the five settled videos and the one out longer than it: 290 and 300.
        usual: 295,
        peers: 6,
        publishedAt: expect.any(String),
      },
    ])
    expect(await panel(slow)).toEqual({
      slow: true,
      views: 20,
      usual: 295,
      peers: 6,
      days: 12,
      title: A,
      options: options.slice(1),
      changes: [],
      languages: ['es'],
    })
    expect(await panel(fine)).toMatchObject({ slow: false, views: 200, usual: 300, changes: [] })
    // A video not on YouTube has nothing to show.
    expect(await panel(await newProject())).toMatchObject({ slow: false, usual: null, changes: [] })
    expect(retitleVideo).not.toHaveBeenCalled()
    expect(ai.translateTitle).not.toHaveBeenCalled()
    expect(google.videoStatistics).not.toHaveBeenCalled()
  })

  it('changes the title on YouTube only when asked, keeps the history and lets you change it back', async () => {
    // YouTube's title rules, and nothing sent for a title it already has.
    for (const [title, error] of [
      ['  ', /Write a title/],
      ['x'.repeat(101), /100 characters/],
      ['Cats <3 boxes', /< or >/],
      [A, /already/],
    ] as const) {
      const refused = await change(slow, title)
      expect(refused.status).toBe(400)
      expect((await refused.json()).error).toMatch(error)
    }
    expect(retitleVideo).not.toHaveBeenCalled()

    // YouTube has the video in Spanish too: its title is translated in the same request.
    retitleVideo.mockImplementationOnce(async (_client, _videoId, _title, translate) => ({
      previous: A,
      localized: await translate(['es'], 'en'),
    }))
    vi.mocked(ai.translateTitle).mockResolvedValueOnce({
      es: 'La verdadera razón por la que los gatos amasan',
    })
    const full = await ok<ProjectFull>(await change(slow, `  ${B}  `))
    expect(retitleVideo).toHaveBeenCalledTimes(1)
    expect(retitleVideo.mock.calls[0].slice(1, 3)).toEqual(['chance-slow', B])
    expect(ai.translateTitle).toHaveBeenCalledTimes(1)
    expect(ai.translateTitle).toHaveBeenCalledWith({ title: B, from: 'en', to: ['es'] })
    expect(full.project.post).toMatchObject({
      title: B,
      description,
      titleOptions: options,
      titleChanges: [{ videoId: 'chance-slow', from: A, at: expect.any(String), views: 20 }],
      translations: [
        {
          language: 'es',
          title: 'La verdadera razón por la que los gatos amasan',
          description: 'Los gatos amasan.',
          basis: translationBasis(B, description),
        },
      ],
    })

    // Not offered again right away: the new title gets a week.
    expect(await listSlow()).toEqual([])
    expect(await panel(slow)).toMatchObject({
      slow: false,
      title: B,
      // The title it had comes back through "Change back", not as an idea.
      options: options.slice(2),
      changes: [{ from: A, views: 20 }],
    })

    // The browser saving the post (without the history, or with an old copy) never loses it.
    const saved = await projectRoute.PATCH(
      new Request('http://localhost/api', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ post: { ...full.project.post, titleChanges: [], description: 'Edited.' } }),
      }),
      ctx(slow),
    )
    expect(saved.status).toBe(200)
    expect((await projects.getProjectRow(slow)).post).toMatchObject({
      description: 'Edited.',
      titleChanges: [{ from: A }],
    })

    // Changing it back is another change, kept the same way.
    retitleVideo.mockResolvedValueOnce({ previous: B, localized: {} })
    const back = await ok<ProjectFull>(await change(slow, A))
    expect(retitleVideo.mock.calls[1].slice(1, 3)).toEqual(['chance-slow', A])
    expect(back.project.post.title).toBe(A)
    expect(back.project.post.titleChanges?.map((c) => c.from)).toEqual([A, B])
    expect(await panel(slow)).toMatchObject({ title: A, options: options.slice(2) })

    // A week after the last change, still slow: offered again.
    const database = await db()
    const project = await projects.getProjectRow(slow)
    const weekAgo = new Date(Date.now() - 8 * day).toISOString()
    await database
      .update(schema.projects)
      .set({
        post: {
          ...project.post,
          titleChanges: project.post.titleChanges?.map((c) => ({ ...c, at: weekAgo })),
        },
      })
      .where(eq(schema.projects.id, slow))
    expect((await listSlow()).map((s) => s.id)).toEqual([slow])
    expect(await panel(slow)).toMatchObject({ slow: true })

    // Posted again as a new upload: its history starts afresh.
    await database
      .update(schema.projects)
      .set({ youtubeVideoId: 'chance-slow-2' })
      .where(eq(schema.projects.id, slow))
    expect(await panel(slow)).toMatchObject({ changes: [], options: options.slice(1) })
    expect(retitleVideo).toHaveBeenCalledTimes(2)
  })

  it('keeps the title as it was when YouTube or Gemini says no', async () => {
    const before = (await projects.getProjectRow(slow)).post
    retitleVideo.mockRejectedValueOnce(
      Object.assign(new Error('quota'), { errors: [{ reason: 'quotaExceeded' }] }),
    )
    const quota = await change(slow, 'Kneading, explained')
    expect(quota.status).toBe(400)
    expect((await quota.json()).error).toMatch(/quota/)

    retitleVideo.mockImplementationOnce(async (_client, _videoId, _title, translate) => ({
      previous: A,
      localized: await translate(['es'], 'en'),
    }))
    vi.mocked(ai.translateTitle).mockRejectedValueOnce(
      new ai.AiError('Gemini free-tier limit reached. Wait a minute and try again.', 'rate_limited'),
    )
    const gemini = await change(slow, 'Kneading, explained')
    expect(gemini.status).toBe(429)
    expect((await gemini.json()).error).toMatch(/Gemini/)
    expect((await projects.getProjectRow(slow)).post).toEqual(before)

    // Not on YouTube, or its channel disconnected: nothing is sent.
    retitleVideo.mockClear()
    const draft = await change(await newProject(), 'A new title')
    expect(draft.status).toBe(400)
    expect((await draft.json()).error).toMatch(/YouTube/)
    const away = await posted('chance-away', 5, 10, { channelId: null, channelYoutubeId: 'UC-gone' })
    const disconnected = await change(away, 'A new title')
    expect(disconnected.status).toBe(400)
    expect((await disconnected.json()).error).toMatch(/channel/)
    expect(retitleVideo).not.toHaveBeenCalled()
  })
})

describe('TikTok and Reels', () => {
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) })
  const download = (id: string) => videoRoute.GET(new Request('http://localhost/api'), ctx(id))
  const mark = (id: string, body: unknown) =>
    crossPostsRoute.POST(
      new Request('http://localhost/api', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      ctx(id),
    )
  const savePost = (id: string, post: unknown) =>
    projectRoute.PATCH(
      new Request('http://localhost/api', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ post }),
      }),
      ctx(id),
    )

  /** A finished Short with its video stored (a file of its own unless `over` says otherwise). */
  async function finishedShort(over: Partial<typeof schema.projects.$inferInsert> = {}) {
    const id = await newProject('portrait')
    const video = await putFile(`projects/${id}/renders/video.mp4`, Buffer.from('the video'), 'video/mp4')
    const project = await projects.getProjectRow(id)
    const database = await db()
    await database
      .update(schema.projects)
      .set({
        outputUrl: video.url,
        status: 'published',
        youtubeVideoId: `yt-${id}`,
        post: { ...project.post, title: 'Why you wake up tired' },
        ...over,
      })
      .where(eq(schema.projects.id, id))
    return id
  }

  async function retitle(id: string, title: string) {
    const database = await db()
    const project = await projects.getProjectRow(id)
    await database
      .update(schema.projects)
      .set({ post: { ...project.post, title } })
      .where(eq(schema.projects.id, id))
  }

  it('downloads the finished video named after its title', async () => {
    const id = await finishedShort()
    const response = await download(id)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('video/mp4')
    expect(response.headers.get('content-disposition')).toBe(
      `attachment; filename="why-you-wake-up-tired.mp4"; filename*=UTF-8''why-you-wake-up-tired.mp4`,
    )
    expect(await response.text()).toBe('the video')

    // A title in another script keeps its name, with a plain one for older browsers.
    await retitle(id, 'なぜ疲れて起きるのか')
    expect((await download(id)).headers.get('content-disposition')).toBe(
      `attachment; filename="video.mp4"; filename*=UTF-8''${encodeURIComponent('なぜ疲れて起きるのか')}.mp4`,
    )
  })

  it('says so when there is no video to download, and never serves another project’s file', async () => {
    const none = await download(await newProject('portrait'))
    expect(none.status).toBe(404)
    expect((await none.json()).error).toMatch(/finished video/)

    const other = await finishedShort()
    const borrowing = await finishedShort({ outputUrl: (await projects.getProjectRow(other)).outputUrl })
    expect((await download(borrowing)).status).toBe(404)

    // Its file gone from storage.
    const removed = await finishedShort()
    rmSync(localPath(keyOfUrl((await projects.getProjectRow(removed)).outputUrl ?? '')))
    expect((await download(removed)).status).toBe(404)
  })

  it('streams a Blob video through the app, so the name holds on another domain', async () => {
    process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_test'
    try {
      const fetchMock = vi.fn(
        async (_url: string, _init?: RequestInit) =>
          new Response('blob video', { headers: { 'content-length': '10', 'content-type': 'video/mp4' } }),
      )
      vi.stubGlobal('fetch', fetchMock)
      const id = await newProject('portrait')
      const blobUrl = `https://store.public.blob.vercel-storage.com/projects/${id}/renders/video.mp4`
      const database = await db()
      await database.update(schema.projects).set({ outputUrl: blobUrl }).where(eq(schema.projects.id, id))
      await retitle(id, 'Why you wake up tired')
      const response = await download(id)
      expect(response.status).toBe(200)
      expect(fetchMock.mock.calls[0][0]).toBe(blobUrl)
      expect(response.headers.get('content-disposition')).toMatch(/filename="why-you-wake-up-tired\.mp4"/)
      expect(response.headers.get('content-length')).toBe('10')
      expect(await response.text()).toBe('blob video')

      // Only from the Blob store, and only this project's render.
      for (const outputUrl of [
        `https://example.com/projects/${id}/renders/video.mp4`,
        `https://store.public.blob.vercel-storage.com/projects/${id}/music/song.mp3`,
      ]) {
        await database.update(schema.projects).set({ outputUrl }).where(eq(schema.projects.id, id))
        expect((await download(id)).status).toBe(404)
      }
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally {
      delete process.env.BLOB_READ_WRITE_TOKEN
    }
  })

  it('marks a Short as posted on each app, with the date and an optional link', async () => {
    const id = await finishedShort()
    const before = Date.now()
    const tiktok = await mark(id, { platform: 'tiktok', posted: true })
    expect(tiktok.status).toBe(200)
    const full = (await tiktok.json()) as ProjectFull
    const at = full.project.post.crossPosts?.tiktok?.at ?? ''
    expect(Date.parse(at)).toBeGreaterThanOrEqual(before)
    expect(full.project.post.crossPosts).toEqual({ tiktok: { at, url: null } })

    // A link added later keeps the date it was posted.
    const link = 'https://www.tiktok.com/@me/video/7300000000000000000'
    await mark(id, { platform: 'tiktok', posted: true, url: ` ${link} ` })
    await mark(id, { platform: 'reels', posted: true, url: 'https://www.instagram.com/reel/abc/' })
    expect((await projects.getProjectRow(id)).post.crossPosts).toEqual({
      tiktok: { at, url: link },
      reels: { at: expect.any(String), url: 'https://www.instagram.com/reel/abc/' },
    })

    // Not a link, not one of the apps, not a Short: refused, and nothing changes.
    const notLink = await mark(id, { platform: 'reels', posted: true, url: 'my reel' })
    expect(notLink.status).toBe(400)
    expect((await notLink.json()).error).toMatch(/link/)
    expect((await mark(id, { platform: 'youtube', posted: true })).status).toBe(400)
    const landscape = await mark(await newProject('landscape'), { platform: 'tiktok', posted: true })
    expect(landscape.status).toBe(400)
    expect((await landscape.json()).error).toMatch(/Shorts/)

    // Undone on one app, the other stays.
    await mark(id, { platform: 'reels', posted: false })
    expect((await projects.getProjectRow(id)).post.crossPosts).toEqual({ tiktok: { at, url: link } })

    // The Projects list shows where each Short is.
    const listed = (await projects.listProjects()).find((p) => p.id === id)
    expect(listed?.crossPosts).toEqual(['tiktok'])
  })

  it('keeps the marks when the browser or the worker saves the post', async () => {
    const id = await finishedShort()
    const response = await mark(id, { platform: 'reels', posted: true })
    const marked = (await response.json()) as ProjectFull
    const kept = marked.project.post.crossPosts
    expect(kept?.reels).toBeTruthy()

    // The browser's copy without them, or with its own: what is stored stays.
    const { crossPosts: _, ...withoutMarks } = marked.project.post
    expect((await savePost(id, { ...withoutMarks, description: 'Edited.' })).status).toBe(200)
    expect((await savePost(id, { ...marked.project.post, crossPosts: {} })).status).toBe(200)
    expect((await projects.getProjectRow(id)).post).toMatchObject({ crossPosts: kept })

    // A worker sending back the post it started with doesn't undo a mark made meanwhile.
    const job = await jobs.startJob(id, 'publish')
    await jobs.applyEvent(job.id, {
      type: 'result',
      patch: { post: { ...withoutMarks, title: 'From the worker' } },
    })
    expect((await projects.getProjectRow(id)).post).toMatchObject({
      title: 'From the worker',
      crossPosts: kept,
    })
  })
})

describe('AI work that keeps going when the page is closed', () => {
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) })
  const json = (body: unknown, url = 'http://localhost/api') =>
    new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  const scene = (narration: string) => ({
    narration,
    visual: '',
    imagePrompt: '',
    characters: [],
    shot: '',
    motion: 'zoom-in' as const,
    onScreenText: '',
    transition: 'cut' as const,
    accent: 'none' as const,
    accentWord: '',
    notes: '',
  })
  const postDraft = (title: string) => ({
    titleOptions: [title],
    description: `All about ${title}.`,
    tags: ['animals'],
    hashtags: [],
    chapters: [],
    thumbnailIdeas: [],
    thumbnailText: '',
    comment: '',
  })
  /** What Gemini was asked to write, in order: "draft:<topic>" and "post:<topic>". */
  let asked: string[] = []
  const draftWell = () =>
    vi.mocked(ai.draftScript).mockImplementation(async (brief) => {
      asked.push(`draft:${brief.topic}`)
      return {
        title: brief.topic,
        script: `All about ${brief.topic}.`,
        scenes: [scene(brief.topic)],
        storyboardError: null,
      }
    })
  const postWell = () =>
    vi.mocked(ai.writePostDetails).mockImplementation(async (input) => {
      asked.push(`post:${input.topic}`)
      return postDraft(input.topic)
    })
  /** New ideas to draft, by title. */
  const addIdeas = async (...titles: string[]) => {
    const database = await db()
    const rows = titles.map((title) => ({ id: crypto.randomUUID(), title, angle: '' }))
    await database.insert(schema.ideas).values(rows)
    return rows.map((r) => r.id)
  }
  /** The run route, as the runner's own call to it reaches the app. */
  const callRunRoute = vi.fn(async (url: string | URL | Request, init?: RequestInit) =>
    runTasksRoute.POST(new Request(url, init), undefined),
  )
  /** Runs the work each response started afterwards, as Vercel would, until none is left. */
  const runLater = async () => {
    for (let i = 0; i < 50 && later.length > 0; i++) await later.shift()?.()
  }
  const createDrafts = async (ids: string[]) => {
    const response = await draftsRoute.POST(
      json({ ids, write: true }, 'http://localhost/api/ideas/drafts'),
      undefined,
    )
    expect(response.status).toBe(200)
    return (await response.json()) as {
      created: { ideaId: string; projectId: string }[]
      batch: DraftBatchDTO
    }
  }
  const latestBatch = async () => {
    const response = await draftsRoute.GET(new Request('http://localhost/api/ideas/drafts'), undefined)
    return ((await response.json()) as { batch: DraftBatchDTO | null }).batch
  }
  const taskRows = async () => {
    const database = await db()
    return database.select().from(schema.tasks).orderBy(schema.tasks.createdAt, schema.tasks.position)
  }
  const expireLease = async (id: string) => {
    const database = await db()
    await database
      .update(schema.tasks)
      .set({ leaseUntil: new Date(Date.now() - 1000) })
      .where(eq(schema.tasks.id, id))
  }

  beforeEach(async () => {
    vi.stubEnv('GEMINI_API_KEY', 'test-key')
    later.length = 0
    asked = []
    callRunRoute.mockClear()
    vi.stubGlobal('fetch', callRunRoute)
    const database = await db()
    await database.delete(schema.tasks)
    await database.update(schema.ideas).set({ status: 'dismissed' })
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.mocked(ai.draftScript).mockReset()
    vi.mocked(ai.writePostDetails).mockReset()
  })

  it('lets one run claim a task, and runs one task at a time', async () => {
    const [a, b] = [await newProject(), await newProject()]
    await tasks.queueBatch([
      { kind: 'draft', projectId: a },
      { kind: 'draft', projectId: b },
    ])
    // Two runners asking at the same moment: one gets the first task, the other nothing.
    const claims = await Promise.all([tasks.claimTask(), tasks.claimTask()])
    const won = claims.filter((c) => c !== null)
    expect(won).toHaveLength(1)
    expect(won[0]).toMatchObject({ projectId: a, status: 'running', attempts: 1 })
    expect(won[0]?.leaseUntil?.getTime()).toBeGreaterThan(Date.now())
    // The second task waits for the first, so two never use Gemini's per-minute limit at once.
    expect(await tasks.claimTask()).toBeNull()
    await tasks.finishTask(won[0], { status: 'done' })
    expect(await tasks.claimTask()).toMatchObject({ projectId: b, status: 'running' })
  })

  it('writes queued drafts in order, each run starting the next in a new request', async () => {
    draftWell()
    postWell()
    const ids = await addIdeas('Octopus hearts', 'Squid ink')
    const { created, batch } = await createDrafts(ids)
    // Answered at once: the writing starts after the response.
    expect(asked).toEqual([])
    expect(later).toHaveLength(1)
    expect(batch).toMatchObject({ running: true, done: 0, total: 4, current: { draft: 1, kind: 'draft' } })
    expect(batch.drafts.map((d) => d.state)).toEqual(['waiting', 'waiting'])

    await runLater()
    expect(asked).toEqual([
      'draft:Octopus hearts',
      'post:Octopus hearts',
      'draft:Squid ink',
      'post:Squid ink',
    ])
    // Every run but the last started the next by calling the app's run route, with its key.
    expect(callRunRoute).toHaveBeenCalledTimes(3)
    const [url, init] = callRunRoute.mock.calls[0]
    expect(String(url)).toMatch(/\/api\/tasks\/run$/)
    expect(new Headers(init?.headers).get('authorization')).toMatch(/^Bearer \S+/)
    expect((await taskRows()).map((t) => t.status)).toEqual(['done', 'done', 'done', 'done'])

    const first = await projects.getProjectFull(created[0].projectId)
    expect(first.project.script).toBe('All about Octopus hearts.')
    expect(first.project.post.title).toBe('Octopus hearts')
    expect(first.tasks).toEqual([])
    // Shown from the server, also after a reload.
    expect(await latestBatch()).toMatchObject({
      running: false,
      done: 4,
      total: 4,
      full: 2,
      partial: 0,
      stopped: null,
      current: null,
    })
  })

  it('never lets a visitor without the key start the runner', async () => {
    const call = (authorization?: string) =>
      runTasksRoute.POST(
        new Request('http://localhost/api/tasks/run', {
          method: 'POST',
          headers: authorization ? { authorization } : {},
        }),
        undefined,
      )
    vi.stubEnv('APP_PASSWORD', 'secret')
    expect((await call()).status).toBe(401)
    expect((await call('Bearer secret')).status).toBe(401)
    expect(later).toHaveLength(0)
    // The app's own call works, with the key derived from the login secret.
    expect((await call(`Bearer ${await taskRunner.runKey()}`)).status).toBe(202)
    expect(later).toHaveLength(1)
  })

  it('counts drafts fully and partly written, as before', async () => {
    vi.mocked(ai.draftScript).mockImplementation(async (brief) => {
      asked.push(`draft:${brief.topic}`)
      if (brief.topic === 'Busy')
        throw new ai.AiError('Gemini is busy right now. Try again in a minute.', 'busy')
      const noScenes = brief.topic === 'No scenes'
      return {
        title: brief.topic,
        script: `All about ${brief.topic}.`,
        scenes: noScenes ? null : [scene(brief.topic)],
        storyboardError: noScenes ? 'Gemini is busy right now. Try again in a minute.' : null,
      }
    })
    vi.mocked(ai.writePostDetails).mockImplementation(async (input) => {
      asked.push(`post:${input.topic}`)
      if (input.topic === 'No post')
        throw new ai.AiError('Gemini answered with something unreadable.', 'bad_output')
      return postDraft(input.topic)
    })
    const { created } = await createDrafts(await addIdeas('Full', 'No scenes', 'No post', 'Busy', 'Last'))
    await runLater()
    // A draft without scenes gets no post details; one that failed doesn't stop the others.
    expect(asked).toEqual([
      'draft:Full',
      'post:Full',
      'draft:No scenes',
      'draft:No post',
      'post:No post',
      'draft:Busy',
      'draft:Last',
      'post:Last',
    ])
    const batch = await latestBatch()
    expect(batch).toMatchObject({ running: false, full: 2, partial: 2, stopped: null, done: 10, total: 10 })
    expect(batch?.drafts.map((d) => d.state)).toEqual(['full', 'partial', 'partial', 'unwritten', 'full'])
    expect(batch?.drafts[1].note).toBe(
      'The script is written, but not its scenes: Gemini is busy right now. Try again in a minute.',
    )
    expect(batch?.drafts[2].note).toBe('Gemini answered with something unreadable.')
    expect(batch?.drafts[3].note).toBe('Gemini is busy right now. Try again in a minute.')
    // The partly written one keeps its script; its scenes are left as they were (none).
    const partly = await projects.getProjectFull(created[1].projectId)
    expect(partly.project.script).toBe('All about No scenes.')
    expect(partly.scenes).toEqual([])
  })

  it('stops the rest of the batch when Gemini’s free daily limit is used up, or there is no key', async () => {
    const limit = "Gemini's free daily limit is used up. It resets at midnight Pacific time."
    vi.mocked(ai.draftScript).mockImplementation(async (brief) => {
      asked.push(`draft:${brief.topic}`)
      if (brief.topic === 'Second') throw new ai.AiError(limit, 'daily_limit')
      return { title: brief.topic, script: 'A script.', scenes: [scene('A script.')], storyboardError: null }
    })
    postWell()
    await createDrafts(await addIdeas('First', 'Second', 'Third'))
    await runLater()
    // Not asked again: every following draft would fail the same way.
    expect(asked).toEqual(['draft:First', 'post:First', 'draft:Second'])
    const batch = await latestBatch()
    expect(batch).toMatchObject({ running: false, full: 1, partial: 0, stopped: limit })
    expect(batch?.drafts.map((d) => d.state)).toEqual(['full', 'unwritten', 'unwritten'])
    expect((await taskRows()).slice(-3).map((t) => [t.status, t.error])).toEqual([
      ['cancelled', limit],
      ['cancelled', limit],
      ['cancelled', limit],
    ])

    vi.stubEnv('GEMINI_API_KEY', '')
    await createDrafts(await addIdeas('No key', 'Still no key'))
    await runLater()
    expect(asked).toHaveLength(3)
    const noKey = await latestBatch()
    expect(noKey?.stopped).toMatch(/GEMINI_API_KEY/)
    expect(noKey?.drafts.map((d) => d.state)).toEqual(['unwritten', 'unwritten'])
  })

  it('tries a task whose run died once more, then gives up with a plain message', async () => {
    const id = await newProject()
    await tasks.queueBatch([
      { kind: 'draft', projectId: id },
      { kind: 'post', projectId: id },
    ])
    const first = await tasks.claimTask()
    expect(first).toMatchObject({ kind: 'draft', attempts: 1 })
    // Its run was cut off: once the lease runs out, the next run takes it again.
    await expireLease(first?.id as string)
    await tasks.recoverStale()
    expect(await tasks.claimTask()).toMatchObject({ id: first?.id, attempts: 2 })
    await expireLease(first?.id as string)
    await tasks.recoverStale()
    const [draft, post] = await taskRows()
    expect(draft.status).toBe('failed')
    expect(draft.error).toMatch(/stopped before it was done, twice/)
    // The rest of that draft is skipped.
    expect(post.status).toBe('cancelled')
    expect(await tasks.claimTask()).toBeNull()
  })

  it('starts the runner again when a page showing tasks is opened, or by the daily cron, if none runs', async () => {
    const id = await newProject()
    await tasks.queueBatch([{ kind: 'draft', projectId: id }])
    // Its run never started (the call to start it failed): opening Ideas starts it.
    await latestBatch()
    expect(later).toHaveLength(1)
    later.length = 0
    // So does opening the project.
    await projectRoute.GET(new Request(`http://localhost/api/projects/${id}`), ctx(id))
    expect(later).toHaveLength(1)
    later.length = 0
    // While a task runs, nothing more is started.
    const running = await tasks.claimTask()
    await latestBatch()
    expect(later).toHaveLength(0)
    // Once that run has died, the daily cron starts one again, after its answer, through the run
    // route: in a request of its own, with its full 300 s.
    await expireLease(running?.id as string)
    expect(await taskRunner.resumeTasks('http://localhost')).toBe(true)
    expect(later).toHaveLength(1)
    await later.shift()?.()
    expect(callRunRoute).toHaveBeenCalledTimes(1)
    expect(later).toHaveLength(1)
  })

  it('stops writing the rest when you ask, and writes one batch at a time', async () => {
    draftWell()
    postWell()
    const ids = await addIdeas('One', 'Two', 'Three')
    await createDrafts(ids.slice(0, 2))
    const busy = await draftsRoute.POST(
      json({ ids: [ids[2]], write: true }, 'http://localhost/api/ideas/drafts'),
      undefined,
    )
    expect(busy.status).toBe(400)
    expect((await busy.json()).error).toMatch(/still writing/)
    const stopped = await stopDraftsRoute.POST(json({}), undefined)
    expect(stopped.status).toBe(200)
    await runLater()
    expect(asked).toEqual([])
    expect(await latestBatch()).toMatchObject({
      running: false,
      full: 0,
      partial: 0,
      stopped: 'Stopped by you.',
    })
  })

  it('records a button’s AI work while it runs, shows it on the project, and refuses it twice', async () => {
    const id = await newProject()
    await projects.updateProject(id, { script: 'Octopuses have three hearts.' })
    let answer: (draft: ReturnType<typeof postDraft>) => void = () => {}
    vi.mocked(ai.writePostDetails).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve
        }),
    )
    const pending = postRoute.POST(json({}), ctx(id))
    await vi.waitFor(async () => expect((await projects.getProjectFull(id)).tasks).toHaveLength(1))
    const [running] = (await projects.getProjectFull(id)).tasks
    expect(running).toMatchObject({ kind: 'post', status: 'running' })
    expect(running.startedAt).toBeTruthy()
    // Pressed again (after reopening the page, or in another tab): refused, no second request.
    const again = await postRoute.POST(json({}), ctx(id))
    expect(again.status).toBe(400)
    expect((await again.json()).error).toBe(
      'Writing the post details is still running for this video. Wait for it to finish.',
    )
    expect(vi.mocked(ai.writePostDetails)).toHaveBeenCalledTimes(1)
    answer(postDraft('Three hearts'))
    expect((await pending).status).toBe(200)
    expect((await projects.getProjectFull(id)).tasks).toEqual([])
    expect((await taskRows()).map((t) => [t.kind, t.status, t.inline])).toEqual([['post', 'done', true]])

    vi.mocked(ai.writePostDetails).mockRejectedValueOnce(
      new ai.AiError('Gemini is busy right now. Try again in a minute.', 'busy'),
    )
    expect((await postRoute.POST(json({}), ctx(id))).status).toBe(503)
    expect((await taskRows()).at(-1)).toMatchObject({
      status: 'failed',
      error: 'Gemini is busy right now. Try again in a minute.',
    })
  })

  it('sends post details as they are written, as the post they make, and saves them', async () => {
    const id = await newProject()
    await projects.updateProject(id, { script: 'Octopuses have three hearts.' })
    let seen: unknown[] = []
    vi.mocked(ai.writePostDetails).mockImplementationOnce(async (_input, events) => {
      seen = (await projects.getProjectFull(id)).tasks
      events?.onPartial?.({ titleOptions: ['Three hearts'] })
      events?.onPartial?.({
        titleOptions: ['Three hearts', 'Blue blood'],
        description: 'All about Three hearts.',
      })
      return { ...postDraft('Three hearts'), titleOptions: ['Three hearts', 'Blue blood'] }
    })
    const events = await eventsOf(await postRoute.POST(live(), ctx(id)))
    expect(events.map((e) => e.type)).toEqual(['partial', 'partial', 'done'])
    // The post as it will be saved, as far as Gemini has written it.
    expect(events[0].data).toMatchObject({
      title: 'Three hearts',
      titleOptions: ['Three hearts'],
      description: '',
      tags: [],
    })
    expect(events[1].data).toMatchObject({
      titleOptions: ['Three hearts', 'Blue blood'],
      description: 'All about Three hearts.',
    })
    const saved = (await projects.getProjectRow(id)).post
    expect(events[2].data).toEqual(saved)
    expect(saved).toMatchObject({ title: 'Three hearts', description: 'All about Three hearts.' })
    // Recorded while it ran, as without streaming.
    expect(seen).toMatchObject([{ kind: 'post', status: 'running' }])
    expect((await taskRows()).map((t) => [t.kind, t.status])).toEqual([['post', 'done']])

    vi.mocked(ai.writePostDetails).mockRejectedValueOnce(
      new ai.AiError('Gemini is busy right now. Try again in a minute.', 'busy'),
    )
    expect(await eventsOf(await postRoute.POST(live(), ctx(id)))).toEqual([
      { type: 'error', error: 'Gemini is busy right now. Try again in a minute.', code: 'busy' },
    ])
    expect((await taskRows()).at(-1)).toMatchObject({
      kind: 'post',
      status: 'failed',
      error: 'Gemini is busy right now. Try again in a minute.',
    })
  })

  it('still writes queued post details with no page listening', async () => {
    postWell()
    const id = await newProject()
    await projects.updateProject(id, { script: 'Octopuses have three hearts.' })
    await tasks.queueBatch([{ kind: 'post', projectId: id }])
    await taskRunner.runNextTask('http://localhost')
    expect(asked).toEqual(['post:Octopuses'])
    // Asked for in one piece: nobody is reading it as it's written.
    expect(vi.mocked(ai.writePostDetails).mock.lastCall?.[1]).toBeUndefined()
    expect((await projects.getProjectRow(id)).post).toMatchObject({
      title: 'Octopuses',
      description: 'All about Octopuses.',
    })
    expect((await taskRows()).map((t) => [t.kind, t.status])).toEqual([['post', 'done']])
  })

  it('marks Write with AI as running until the script and scenes are saved, even if the page goes', async () => {
    const id = await newProject()
    let seen: unknown[] = []
    vi.mocked(ai.draftScript).mockImplementationOnce(async () => {
      seen = (await projects.getProjectFull(id)).tasks
      return {
        title: 'Octopus hearts',
        script: 'Three hearts.',
        scenes: [scene('Three hearts.')],
        storyboardError: null,
      }
    })
    const response = await draftRoute.POST(json({ notes: '' }), ctx(id))
    // The page is closed straight away.
    await response.body?.cancel()
    await vi.waitFor(async () => expect((await taskRows()).at(-1)?.status).toBe('done'))
    expect(seen).toMatchObject([{ kind: 'draft', status: 'running' }])
    const full = await projects.getProjectFull(id)
    expect(full.project.script).toBe('Three hearts.')
    expect(full.scenes.map((s) => s.narration)).toEqual(['Three hearts.'])
    expect(full.tasks).toEqual([])

    // A draft queued from Ideas shows on its project, and Write with AI waits for it.
    await tasks.queueBatch([{ kind: 'draft', projectId: id }])
    expect((await projects.getProjectFull(id)).tasks).toMatchObject([{ kind: 'draft', status: 'queued' }])
    const refused = await draftRoute.POST(json({ notes: '' }), ctx(id))
    expect(refused.status).toBe(400)
    expect((await refused.json()).error).toBe(
      'Writing the script and scenes is queued for this video. Wait for it to finish.',
    )
  })

  it('still skips a draft’s post details when its script failed, and goes on with the next draft', async () => {
    vi.mocked(ai.draftScript).mockImplementation(async (brief) => {
      asked.push(`draft:${brief.topic}`)
      if (brief.topic === 'Refused')
        throw new ai.AiError('Gemini returned an empty script. Try again.', 'bad_output')
      return { title: brief.topic, script: 'A script.', scenes: [scene('A script.')], storyboardError: null }
    })
    postWell()
    await createDrafts(await addIdeas('Refused', 'Fine'))
    await runLater()
    expect(asked).toEqual(['draft:Refused', 'draft:Fine', 'post:Fine'])
    expect((await taskRows()).map((t) => [t.kind, t.status, t.error])).toEqual([
      ['draft', 'failed', 'Gemini returned an empty script. Try again.'],
      ['post', 'cancelled', 'Not started, because the part before it did not finish.'],
      ['draft', 'done', null],
      ['post', 'done', null],
    ])
  })

  describe('pictures made on the server', () => {
    /** Pictures being made right now, and the most at once. */
    let painting = 0
    let mostAtOnce = 0
    /**
     * The first picture of each two waits (a while at most) for the second to be asked for, so a
     * task that makes them one after the other would show.
     */
    let pairUp = false
    /** Scenes Gemini won't make a picture for (by narration), and what it says. */
    let refuse: Record<string, Error> = {}
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
    beforeEach(() => {
      painting = 0
      mostAtOnce = 0
      pairUp = false
      refuse = {}
      // "picture:<narration>" in `asked`, in the order Gemini was asked.
      vi.mocked(ai.generateImage).mockImplementation(async ({ prompt }) => {
        const name = /An image showing: (\w+)/.exec(prompt)?.[1] ?? '?'
        asked.push(`picture:${name}`)
        painting++
        mostAtOnce = Math.max(mostAtOnce, painting)
        try {
          for (let i = 0; pairUp && asked.length % 2 === 1 && i < 100; i++) await sleep(5)
          if (refuse[name]) throw refuse[name]
          return { data: Buffer.from(`picture of ${name}`), mimeType: 'image/png' }
        } finally {
          painting--
        }
      })
    })
    afterEach(() => {
      vi.mocked(ai.generateImage).mockReset()
    })

    /** A project with a scene per name, each narrated "<name>." */
    const withScenes = async (...names: string[]) => {
      const id = await newProject()
      await projects.replaceScenes(
        id,
        names.map((name, i) => ({ start: i * 4, end: i * 4 + 4, narration: `${name}.` })),
      )
      return { id, scenes: await projects.getScenes(id) }
    }
    /** Images → Generate missing. */
    const generateMissing = async (id: string) => {
      const response = await picturesRoute.POST(json({}), ctx(id))
      return { status: response.status, body: await response.json() }
    }
    const pictured = async (id: string) =>
      (await projects.getScenes(id)).map((s) => (s.imageUrl ? 'picture' : 'none'))

    it('makes every missing picture on the server, two side by side, in scene order', async () => {
      pairUp = true
      const { id, scenes } = await withScenes('One', 'Two', 'Three', 'Four', 'Five')
      // Scene two has a picture of its own: left as it is.
      const own = await putFile(`projects/${id}/scenes/own.png`, Buffer.from('own'), 'image/png')
      await sceneRoute.PATCH(json({ imageUrl: own.url }), ctx(scenes[1].id))

      const queued = await generateMissing(id)
      expect(queued.status).toBe(200)
      const full = queued.body as ProjectFull
      // Answered at once: the pictures are made after the response, two to a task.
      expect(asked).toEqual([])
      expect(later).toHaveLength(1)
      expect(full.pictures).toMatchObject({ running: true, done: 0, total: 4, failed: [], stopped: null })
      expect(full.tasks.map((t) => [t.kind, t.status, t.sceneIds])).toEqual([
        ['picture', 'queued', [scenes[0].id, scenes[2].id]],
        ['picture', 'queued', [scenes[3].id, scenes[4].id]],
      ])

      await runLater()
      // Side by side within a task, and one task at a time.
      expect(mostAtOnce).toBe(2)
      expect(asked.slice(0, 2).sort()).toEqual(['picture:One', 'picture:Three'])
      expect(asked.slice(2).sort()).toEqual(['picture:Five', 'picture:Four'])
      // The first run started the second in a request of its own.
      expect(callRunRoute).toHaveBeenCalledTimes(1)
      const after = await projects.getProjectFull(id)
      expect(await pictured(id)).toEqual(['picture', 'picture', 'picture', 'picture', 'picture'])
      expect(after.scenes[1].imageUrl).toBe(own.url)
      expect(after.scenes[0].imageUrl).toMatch(new RegExp(`projects/${id}/scenes/\\w+-scene-001\\.png$`))
      for (const s of after.scenes) expect(stored(keyOfUrl(s.imageUrl as string))).toBe(true)
      expect(after.tasks).toEqual([])
      expect(after.pictures).toMatchObject({
        running: false,
        done: 4,
        total: 4,
        made: 4,
        failed: [],
        stopped: null,
      })
    })

    it('fails only the scene of a picture Gemini won’t make, and makes the rest', async () => {
      const { id, scenes } = await withScenes('One', 'Two', 'Three', 'Four', 'Five')
      const blocked =
        'Gemini would not make this image (PROHIBITED_CONTENT). Reword the prompt and try again.'
      refuse.Two = new ai.AiError(blocked, 'bad_output')
      refuse.Four = new ai.AiError('Gemini did not return an image. Try again.', 'bad_output')
      await generateMissing(id)
      await runLater()
      expect([...asked].sort()).toEqual([
        'picture:Five',
        'picture:Four',
        'picture:One',
        'picture:Three',
        'picture:Two',
      ])
      expect(await pictured(id)).toEqual(['picture', 'none', 'picture', 'none', 'picture'])
      const full = await projects.getProjectFull(id)
      expect(full.pictures).toMatchObject({ running: false, done: 5, total: 5, made: 3, stopped: null })
      // Each says why on its scene.
      expect(full.pictures?.failed).toEqual([
        { sceneId: scenes[1].id, error: blocked },
        { sceneId: scenes[3].id, error: 'Gemini did not return an image. Try again.' },
      ])
      expect((await taskRows()).map((t) => t.status)).toEqual(['done', 'done', 'done'])
    })

    it('goes on with the other pictures when a run dies twice', async () => {
      const { id, scenes } = await withScenes('One', 'Two', 'Three')
      await generateMissing(id)
      later.length = 0
      const first = await tasks.claimTask()
      await expireLease(first?.id as string)
      await tasks.recoverStale()
      expect(await tasks.claimTask()).toMatchObject({ id: first?.id, attempts: 2 })
      await expireLease(first?.id as string)
      await tasks.recoverStale()
      // Given up, but the next picture is still queued: it doesn't build on this one.
      expect((await taskRows()).map((t) => t.status)).toEqual(['failed', 'queued'])
      await taskRunner.runNextTask('http://localhost')
      expect(asked).toEqual(['picture:Three'])
      const full = await projects.getProjectFull(id)
      expect(full.pictures?.failed.map((f) => f.sceneId)).toEqual([scenes[0].id, scenes[1].id])
      expect(full.pictures?.failed[0].error).toMatch(/stopped before it was done, twice/)
      expect(full.pictures).toMatchObject({ running: false, made: 1, stopped: null })
    })

    it('stops the rest when every picture would fail the same way: billing, the daily limit, no key', async () => {
      const billing =
        'This Gemini model is not on the free tier. Turn on billing for the Google Cloud project of your Gemini API key, or choose another model in the environment settings.'
      const { id, scenes } = await withScenes('One', 'Two', 'Three', 'Four', 'Five', 'Six')
      refuse.Three = new ai.AiError(billing, 'billing')
      await generateMissing(id)
      await runLater()
      // Not asked again: every picture after it would fail the same way. The one made beside it is kept.
      expect([...asked].sort()).toEqual(['picture:Four', 'picture:One', 'picture:Three', 'picture:Two'])
      expect(await pictured(id)).toEqual(['picture', 'picture', 'none', 'picture', 'none', 'none'])
      const full = await projects.getProjectFull(id)
      expect(full.pictures).toMatchObject({
        running: false,
        made: 3,
        stopped: billing,
        failed: [{ sceneId: scenes[2].id, error: billing }],
      })
      expect((await taskRows()).map((t) => [t.status, t.error])).toEqual([
        ['done', null],
        ['done', null],
        ['cancelled', billing],
      ])

      const limit = "Gemini's free daily limit is used up. It resets at midnight Pacific time."
      refuse = { Three: new ai.AiError(limit, 'daily_limit') }
      asked = []
      await generateMissing(id)
      await runLater()
      expect([...asked].sort()).toEqual(['picture:Five', 'picture:Three'])
      expect(await pictured(id)).toEqual(['picture', 'picture', 'none', 'picture', 'picture', 'none'])
      expect((await projects.getProjectFull(id)).pictures).toMatchObject({ stopped: limit, made: 1 })

      // No key: refused at once. A key removed while they wait stops them at the first.
      vi.stubEnv('GEMINI_API_KEY', '')
      const noKey = await generateMissing(id)
      expect(noKey.status).toBe(400)
      expect(noKey.body.error).toMatch(/GEMINI_API_KEY/)
      vi.stubEnv('GEMINI_API_KEY', 'test-key')
      await generateMissing(id)
      vi.stubEnv('GEMINI_API_KEY', '')
      asked = []
      await runLater()
      expect(asked).toEqual([])
      expect((await projects.getProjectFull(id)).pictures?.stopped).toBeNull()
      expect((await projects.getProjectFull(id)).pictures?.failed[0].error).toMatch(/GEMINI_API_KEY/)
    })

    it('stops making the rest when you ask', async () => {
      const { id } = await withScenes('One', 'Two', 'Three', 'Four', 'Five')
      await generateMissing(id)
      // The first two are made; that run starts the next in a request of its own.
      await later.shift()?.()
      expect(later).toHaveLength(1)
      const response = await stopPicturesRoute.POST(json({}), ctx(id))
      expect(response.status).toBe(200)
      const stopped = (await response.json()) as ProjectFull
      expect(stopped.tasks).toEqual([])
      expect(stopped.pictures).toMatchObject({
        running: false,
        done: 5,
        total: 5,
        made: 2,
        failed: [],
        stopped: 'Stopped by you.',
      })
      await runLater()
      expect([...asked].sort()).toEqual(['picture:One', 'picture:Two'])
      expect(await pictured(id)).toEqual(['picture', 'picture', 'none', 'none', 'none'])
    })

    it('records a scene’s Generate while it runs, and never makes one scene’s picture twice at once', async () => {
      const { id, scenes } = await withScenes('One', 'Two', 'Three')
      let finish: () => void = () => {}
      vi.mocked(ai.generateImage).mockImplementationOnce(async () => {
        asked.push('picture:One')
        await new Promise<void>((resolve) => {
          finish = resolve
        })
        return { data: Buffer.from('picture of One'), mimeType: 'image/png' }
      })
      const pending = sceneImageRoute.POST(json({}), ctx(scenes[0].id))
      await vi.waitFor(async () => expect((await projects.getProjectFull(id)).tasks).toHaveLength(1))
      expect((await projects.getProjectFull(id)).tasks).toMatchObject([
        { kind: 'picture', status: 'running', sceneIds: [scenes[0].id] },
      ])
      // Pressed again (after reopening the page, or in another tab): refused, no second picture.
      const again = await sceneImageRoute.POST(json({}), ctx(scenes[0].id))
      expect(again.status).toBe(400)
      expect((await again.json()).error).toBe(
        "Making this scene's picture is still running for this video. Wait for it to finish.",
      )

      // Generate missing leaves it out, and asking again queues nothing more.
      const queued = await generateMissing(id)
      expect(queued.body.pictures).toMatchObject({ running: true, total: 2 })
      expect((queued.body as ProjectFull).tasks.map((t) => t.sceneIds)).toEqual([
        [scenes[0].id],
        [scenes[1].id, scenes[2].id],
      ])
      const twice = await generateMissing(id)
      expect(twice.status).toBe(400)
      expect(twice.body.error).toBe('Every scene without a picture is already being made.')
      // A queued scene can't be made on its own meanwhile.
      const waiting = await sceneImageRoute.POST(json({}), ctx(scenes[1].id))
      expect(waiting.status).toBe(400)
      expect((await waiting.json()).error).toBe(
        "Making this scene's picture is queued for this video. Wait for it to finish.",
      )

      finish()
      const done = await pending
      expect(done.status).toBe(200)
      expect((await done.json()).imageUrl).toMatch(new RegExp(`projects/${id}/scenes/\\w+-scene-001\\.png$`))
      await runLater()
      expect([...asked].sort()).toEqual(['picture:One', 'picture:Three', 'picture:Two'])
      expect((await taskRows()).map((t) => [t.kind, t.inline, t.status])).toEqual([
        ['picture', true, 'done'],
        ['picture', false, 'done'],
      ])
      expect(await pictured(id)).toEqual(['picture', 'picture', 'picture'])
      const all = await generateMissing(id)
      expect(all.status).toBe(400)
      expect(all.body.error).toBe('Every scene has a picture.')
    })
  })
})

describe('AI speed in Settings', () => {
  /** A Gemini call, kept as the client tells it, `daysAgo` days ago. */
  const call = (task: string, seconds: number, extra: { error?: string; daysAgo?: number } = {}) => ({
    id: crypto.randomUUID(),
    task,
    model: 'gemini-3.8-flash',
    ms: seconds * 1000,
    tries: 1,
    waitedMs: 0,
    firstWordsMs: null,
    thinkingTokens: null,
    writtenTokens: 1200,
    error: extra.error ?? null,
    createdAt: new Date(Date.now() - (extra.daysAgo ?? 0) * 24 * 60 * 60_000),
  })

  it('names each kind of work without what tells its parts apart', () => {
    expect(aiCalls.kindOf('storyboard part 12')).toBe('storyboard')
    expect(aiCalls.kindOf('scene layers (part 2 of 4)')).toBe('scene layers')
    expect(aiCalls.kindOf('translation (es, fr, de)')).toBe('translation')
    expect(aiCalls.kindOf('title translation (es)')).toBe('title translation')
    expect(aiCalls.kindOf('script (live)')).toBe('script (live)')
  })

  it('sums up the last week by kind of work, slowest first, with the slowest calls and why they failed', async () => {
    const database = await db()
    await database.delete(schema.aiCalls)
    await database.insert(schema.aiCalls).values([
      call('storyboard part 1', 40),
      call('storyboard part 2', 60),
      call('storyboard part 3', 270, { error: 'timeout' }),
      call('effects', 8),
      call('effects', 12, { error: 'busy' }),
      // Older than a week: left out of the sum, and kept until the month is over.
      call('ideas', 500, { daysAgo: 9 }),
      // Older than a month: dropped by the daily cron.
      call('ideas', 500, { daysAgo: 31 }),
    ])
    const response = await aiSpeedRoute.GET(new Request('http://localhost/api/ai-speed'), undefined)
    const speed = (await response.json()) as Awaited<ReturnType<typeof aiCalls.aiSpeed>>
    expect(speed.kinds).toEqual([
      { task: 'storyboard', calls: 3, failed: 1, outOfTime: 1, typicalSeconds: 60, slowestSeconds: 270 },
      { task: 'effects', calls: 2, failed: 1, outOfTime: 0, typicalSeconds: 12, slowestSeconds: 12 },
    ])
    expect(speed.slowest.map((c) => [c.task, c.seconds, c.error])).toEqual([
      ['storyboard part 3', 270, 'timeout'],
      ['storyboard part 2', 60, null],
      ['storyboard part 1', 40, null],
      ['effects', 12, 'busy'],
      ['effects', 8, null],
    ])
    expect(await aiCalls.pruneAiCalls()).toBe(1)
    expect(await database.select().from(schema.aiCalls)).toHaveLength(6)
  })
})
