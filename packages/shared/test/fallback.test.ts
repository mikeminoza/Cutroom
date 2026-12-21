import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { inOneChunk } from './one-chunk'

const generateContent = vi.hoisted(() => vi.fn())
const generateContentStream = vi.hoisted(() => vi.fn())
/** The live script, streamed as plain text. */
const scriptStream = vi.fn()
vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = { generateContent, generateContentStream }
  },
  createPartFromUri: () => ({}),
}))

beforeEach(() => {
  process.env.GEMINI_API_KEY = 'test-key'
  generateContent.mockReset()
  generateContentStream.mockReset()
  scriptStream.mockReset()
  // The script comes from scriptStream; structured answers, faked in one piece, as one chunk.
  generateContentStream.mockImplementation((request) =>
    request.config.responseMimeType ? inOneChunk(generateContent)(request) : scriptStream(request),
  )
  // Each test starts with a Gemini client that knows of no used-up limit.
  vi.resetModules()
})
afterEach(() => {
  delete process.env.GEMINI_API_KEY
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

/** A per-day quota running out, as Gemini says it. */
const dailyLimit = () =>
  Object.assign(
    new Error(
      'Quota exceeded for metric: generate_requests_per_model_per_day, limit: 20. GenerateRequestsPerDayPerProjectPerModel-FreeTier',
    ),
    { status: 429 },
  )
const oneIdea = { text: JSON.stringify({ ideas: [{ title: 'Capybara wants pizza', angle: 'A' }] }) }
const askForIdeas = async () => {
  const { generateIdeas } = await import('../src/ai')
  return generateIdeas({
    niche: 'Cappy the capybara',
    audience: '',
    tone: '',
    language: 'en',
    format: 'landscape',
    count: 1,
    direction: '',
    avoid: [],
    topTitles: [],
  })
}
const modelsAsked = () => generateContent.mock.calls.map(([request]) => request.model)

describe("when the main model's free daily limit is used up", () => {
  it('answers with Flash-Lite instead, and goes on with it for the next calls', async () => {
    generateContent.mockRejectedValueOnce(dailyLimit()).mockResolvedValue(oneIdea)
    await expect(askForIdeas()).resolves.toEqual([{ title: 'Capybara wants pizza', angle: 'A' }])
    expect(modelsAsked()).toEqual(['gemini-3.8-flash', 'gemini-3.5-flash-lite'])
    // Flash-Lite thinks as little as it can.
    expect(generateContent.mock.calls[1][0].config.thinkingConfig).toEqual({ thinkingLevel: 'MINIMAL' })
    // No request spent on the main model again today.
    await askForIdeas()
    expect(modelsAsked()).toEqual(['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.5-flash-lite'])
  })

  it('asks the main model again once the limit resets, at midnight Pacific time', async () => {
    // 10:00 in California.
    vi.useFakeTimers({ now: new Date('2026-12-21T18:00:00Z'), toFake: ['Date'] })
    generateContent.mockRejectedValueOnce(dailyLimit()).mockResolvedValue(oneIdea)
    await askForIdeas()
    // 23:30, the same day: still Flash-Lite.
    vi.setSystemTime(new Date('2026-12-22T07:30:00Z'))
    await askForIdeas()
    // 00:30, the next day: the main model's limit is back.
    vi.setSystemTime(new Date('2026-12-22T08:30:00Z'))
    await askForIdeas()
    expect(modelsAsked()).toEqual([
      'gemini-3.8-flash',
      'gemini-3.5-flash-lite',
      'gemini-3.5-flash-lite',
      'gemini-3.8-flash',
    ])
  })

  it("says both limits are used up when Flash-Lite's is too", async () => {
    generateContent.mockRejectedValue(dailyLimit())
    await expect(askForIdeas()).rejects.toMatchObject({
      code: 'daily_limit',
      message:
        "Gemini's free daily limits are used up, for the main model and for Flash-Lite. They reset at midnight Pacific time.",
    })
    // Once each: waiting won't bring either back before midnight.
    expect(modelsAsked()).toEqual(['gemini-3.8-flash', 'gemini-3.5-flash-lite'])
    // And no request is spent on the main model again today.
    await expect(askForIdeas()).rejects.toMatchObject({ code: 'daily_limit' })
    expect(modelsAsked()).toHaveLength(3)
    expect(modelsAsked()[2]).toBe('gemini-3.5-flash-lite')
  })

  it('has nothing to fall back to for the jobs already on Flash-Lite, or when both models are the same', async () => {
    const { breakoutQueries } = await import('../src/ai')
    generateContent.mockRejectedValue(dailyLimit())
    await expect(breakoutQueries({ niche: 'Capybaras', audience: '' })).rejects.toMatchObject({
      code: 'daily_limit',
      message: "Gemini's free daily limit is used up. It resets at midnight Pacific time.",
    })
    expect(modelsAsked()).toEqual(['gemini-3.5-flash-lite'])

    vi.stubEnv('GEMINI_LITE_MODEL', 'gemini-3.8-flash')
    await expect(askForIdeas()).rejects.toMatchObject({
      message: "Gemini's free daily limit is used up. It resets at midnight Pacific time.",
    })
    expect(modelsAsked()).toEqual(['gemini-3.5-flash-lite', 'gemini-3.8-flash'])
  })

  it('writes the live script, and its scenes, with Flash-Lite', async () => {
    const { draftScript } = await import('../src/ai')
    const script = Array.from({ length: 50 }, (_, i) => `w${i}.`).join(' ')
    scriptStream.mockRejectedValueOnce(dailyLimit()).mockImplementationOnce(async () =>
      (async function* () {
        yield { text: 'Title\n\n' }
        yield { text: script, candidates: [{ finishReason: 'STOP' }] }
      })(),
    )
    generateContent.mockResolvedValue({
      text: JSON.stringify({
        scenes: [
          { narration: script, visual: '', imagePrompt: '', characters: [], shot: '', motion: 'zoom-in' },
        ],
      }),
    })
    const restarts: number[] = []
    const draft = await draftScript(
      { topic: 'Sleep', audience: '', tone: '', language: 'en', minutes: 1, format: 'landscape' },
      { pace: 3, artStyle: '', format: 'landscape', characters: [] },
      { onRestart: () => restarts.push(1) },
    )
    expect(draft).toMatchObject({ title: 'Title', script, storyboardError: null })
    expect(scriptStream.mock.calls.map(([request]) => request.model)).toEqual([
      'gemini-3.8-flash',
      'gemini-3.5-flash-lite',
    ])
    expect(modelsAsked()).toEqual(['gemini-3.5-flash-lite'])
    // Nothing was written before the limit said no: nothing to start over on the page.
    expect(restarts).toEqual([])
  })
})
