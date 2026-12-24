import 'dotenv/config'

import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'

import ky from 'ky'
import ID3 from 'node-id3'
import { OpenAIClient, type SpeechParams } from 'openai-fetch'
import pMap from 'p-map'
import { UnrealSpeechClient } from 'unrealspeech-api'

import type { BookMetadata, ContentChunk } from './types'
import { splitChapters, splitText } from './chapters'
import { assert, fileExists, getEnv, hashObject, readJsonFile } from './utils'

type TTSEngine = 'openai' | 'unrealspeech'

async function main() {
  const asin = getEnv('ASIN')
  assert(asin, 'ASIN is required')

  // If force mode, we'll always regenerate all of the audio files.
  const force = getEnv('FORCE') === 'true'

  // In preview mode, we only export the first page of the book.
  const isPreview = getEnv('AUDIOBOOK_PREVIEW') === 'true'

  const outDir = path.join('out', asin)
  const audioOutDir = path.join(outDir, isPreview ? 'audio-previews' : 'audio')
  await fs.mkdir(audioOutDir, { recursive: true })

  const rawContent = await readJsonFile<ContentChunk[]>(
    path.join(outDir, 'content.json')
  )
  const content = rawContent.filter((c) => !isPreview || c.page === 1)
  assert(content.length, 'no book content found')

  const metadata = await readJsonFile<BookMetadata>(
    path.join(outDir, 'metadata.json')
  )
  assert(metadata.meta, 'invalid book metadata: missing meta')
  assert(metadata.toc?.length, 'invalid book metadata: missing toc')

  // TTS engine configuration
  const ttsEngine = (getEnv('TTS_ENGINE') as TTSEngine) ?? 'unrealspeech'
  assert(
    ttsEngine === 'openai' || ttsEngine === 'unrealspeech',
    `Invalid TTS engine "${ttsEngine}"`
  )
  // NOTE: OpenAI is shutting its speech models down on January 6, 2027.
  const openaiEngineParams: Omit<SpeechParams, 'input'> = {
    model: 'tts-1-hd',
    voice: (getEnv('OPENAI_TTS_VOICE') as any) ?? 'alloy',
    response_format: 'mp3'
  }
  const unrealSpeechEngineParams: Omit<
    Parameters<UnrealSpeechClient['speech']>[0],
    'text'
  > = {
    voiceId: getEnv('UNREAL_SPEECH_VOICE') ?? 'Scarlett'
  }
  const ttsEngineParams: any =
    ttsEngine === 'openai' ? openaiEngineParams : unrealSpeechEngineParams
  const ttsEngineVoice =
    ttsEngine === 'openai'
      ? openaiEngineParams.voice
      : unrealSpeechEngineParams.voiceId
  assert(ttsEngineVoice, 'Invalid TTS engine config: missing voice')

  const unrealSpeech =
    ttsEngine === 'unrealspeech' ? new UnrealSpeechClient() : undefined
  const openai = ttsEngine === 'openai' ? new OpenAIClient() : undefined
  const maxCharactersPerAudioBatch = ttsEngine === 'openai' ? 4096 : 3000

  const title = metadata.meta.title
  const authors = metadata.meta.authorList

  const configDirHash = hashObject({
    ttsEngine,
    ttsEngineParams,
    title,
    authors,
    content
  })
  const configDir = `${ttsEngine}-${ttsEngineVoice}-${configDirHash}`
  const ttsOutDir = path.join(audioOutDir, configDir)
  await fs.mkdir(ttsOutDir, { recursive: true })

  const batches: Array<{
    title?: string
    text: string
  }> = []

  batches.push({
    title,
    text: `${isPreview ? 'Audiobook Preview of ' : ''}${title}

By ${authors.join(', ')}`
  })

  for (const { tocItem, chunks } of splitChapters(metadata.toc, content)) {
    if (isPreview && !chunks.length) continue

    // Aggregate the text
    const text = chunks
      .map((chunk) => chunk.text)
      .join(' ')
      .replaceAll('\n', '\n\n')

    // Split the text in this chapter into paragraphs.
    const t = `${tocItem.label}

${text}`
      .split('\n\n')
      .flatMap((paragraph) => splitText(paragraph, maxCharactersPerAudioBatch))

    // Combine successive paragraphs if they can fit with a single audio batch.
    let j = 0
    do {
      const chunk = t[j]!

      if (j < t.length - 1) {
        const nextChunk = t[j + 1]!

        const combined = `${chunk}\n\n${nextChunk}`
        if (combined.length <= maxCharactersPerAudioBatch) {
          t[j] = combined
          t.splice(j + 1, 1)
          continue
        }
      }

      ++j
    } while (j < t.length)

    for (const [k, element] of t.entries()) {
      batches.push({
        title: k === 0 ? tocItem.label : undefined,
        text: element!
      })
    }
  }

  if (isPreview) {
    batches.push({ text: 'End of preview' })
  }

  console.log()
  console.log(batches)
  console.log(
    `\nGenerating audio for ${batches.length} batches to ${ttsOutDir}`
  )
  const audioPadding = `${batches.length}`.length

  const audioChunks = await pMap(
    batches,
    async (batch, index) => {
      const audioBaseFilename = `${index}`.padStart(audioPadding, '0')
      const audioFilePath = path.join(ttsOutDir, `${audioBaseFilename}.mp3`)
      const result = { ...batch, audioFilePath }

      // Don't recreate the audio file for this batch if it already exists.
      // Allow `process.env.FORCE` to override this behavior.
      if (!force && (await fileExists(audioFilePath))) {
        console.log(`Skipping audio batch ${index + 1}: ${audioFilePath}`)
        return result
      }

      console.log(`Generating audio batch ${index + 1}: ${audioFilePath}`)
      let audio: ArrayBuffer

      if (ttsEngine === 'openai') {
        audio = await openai!.createSpeech({
          ...ttsEngineParams,
          input: batch.text
        })
      } else {
        const res = await unrealSpeech!.speech({
          ...ttsEngineParams,
          text: batch.text
        })
        console.log(res)

        audio = await ky.get(res.OutputUri).arrayBuffer()
      }

      await fs.writeFile(audioFilePath, Buffer.from(audio))
      return result
    },
    { concurrency: 32 }
  )

  const audioConcatInputFilePath = path.join(ttsOutDir, 'files.txt')
  const audioConcatInput = audioChunks
    .map((a) => `file ${path.basename(a.audioFilePath)}`)
    .join('\n')
  await fs.writeFile(audioConcatInputFilePath, audioConcatInput)
  const audiobookOutputFilePath = path.join(ttsOutDir, 'audiobook.mp3')

  console.log(
    `\nUsing ffmpeg to concat audiobook from ${audioChunks.length} files...`
  )

  // Re-encode as 64 kbps mono, which is plenty for speech and much smaller
  // than the TTS providers' output.
  execFileSync(
    'ffmpeg',
    [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-stats',
      '-f',
      'concat',
      '-i',
      audioConcatInputFilePath,
      '-map_metadata',
      '-1',
      '-c:a',
      'libmp3lame',
      '-b:a',
      '64k',
      '-ac',
      '1',
      audiobookOutputFilePath
    ],
    { stdio: 'inherit' }
  )

  try {
    // Add ID3 metadata to the MP3 audiobook file.
    await new Promise<void>((resolve, reject) => {
      const res = ID3.update(
        {
          title: isPreview ? `Preview of ${title}` : title,
          artist: authors.join('/'),
          encodedBy: 'https://github.com/transitive-bullshit/kindle-ai-export',
          commercialUrl: [`https://www.amazon.com/dp/${asin}`]
          // image: 'https://m.media-amazon.com/images/I/41sMaof0iQL.jpg', // TODO
        },
        audiobookOutputFilePath
      )

      if (res !== true) {
        reject(res)
      } else {
        resolve()
      }
    })
  } catch (err: any) {
    console.warn(
      `(warning) Failed to add extra ID3 metadata to audiobook: ${err.message}\n`
    )
  }

  console.log(`\nGenerated audiobook: ${audiobookOutputFilePath}`)
}

await main()
