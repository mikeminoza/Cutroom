// For tests that fake Gemini's answers in one piece (generateContent): the Gemini client streams
// every structured answer, so its stream gets the same answer, as one chunk.

/** A generateContentStream that answers what `generateContent` answers, in one chunk. */
export function inOneChunk(generateContent: (request: any) => any) {
  return async (request: any) => {
    const response = await generateContent(request)
    return (async function* () {
      yield response
    })()
  }
}
