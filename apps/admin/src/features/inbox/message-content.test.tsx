import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
vi.mock('@tanstack/react-router', () => ({ Link: ({children}:{children?:React.ReactNode}) => <span>{children}</span> }))
import { MessageBody, VoicePlayer, copyableMessageText, isImageOnlyMessage } from './message-content'
import type { InboxMessage } from './api'
const message = { id:'m1', body:'Hello', direction:'INBOUND', kind:'text' } as unknown as InboxMessage
describe('MessageBody mention reply', () => {
  it('mobile clean: reply button desktop-hover only', async () => {
    const screen = await render(<MessageBody message={message} onReply={vi.fn()} />)
    const button = screen.getByRole('button', { name: 'Reply to this message' })
    await expect.element(button).toHaveClass(/hidden/)
    await expect.element(button).toHaveClass(/md:block/)
  })
  it('long-press opens reactions', async () => {
    try {
      const onLongPress = vi.fn(); const onReply = vi.fn()
      const screen = await render(<MessageBody message={message} onReply={onReply} onLongPress={onLongPress} />)
      const bubble = screen.getByText('Hello').element().closest('span.group') as HTMLElement
      bubble.dispatchEvent(new TouchEvent('touchstart', { bubbles:true, touches:[new Touch({identifier:1,target:bubble,clientX:10,clientY:10})] }))
      await new Promise((r) => setTimeout(r, 600))
      expect(onLongPress).toHaveBeenCalledWith(message)
      expect(onReply).not.toHaveBeenCalled()
    } finally { /* real timers */ }
  })
})

describe('image bubble (Boss 2026-12-16)', () => {
  const imageMessage = {
    id: 'm2', body: '[image]', kind: 'inbound',
    attachment: { kind: 'image', url: '/images/favicon.png', status: 'ok' },
  } as unknown as InboxMessage
  it('placeholder body never renders under the photo', async () => {
    const screen = await render(<MessageBody message={imageMessage} onReply={vi.fn()} />)
    await expect.element(screen.getByRole('img')).toBeVisible()
    expect(document.body.textContent).not.toContain('[image]')
    expect(document.body.textContent).not.toContain('Remove media')
    expect(isImageOnlyMessage(imageMessage)).toBe(true)
    expect(copyableMessageText(imageMessage)).toBe('')
  })
  it('a real caption still renders and is copyable', async () => {
    const captioned = { ...imageMessage, body: 'Ei design ta chai' } as unknown as InboxMessage
    const screen = await render(<MessageBody message={captioned} onReply={vi.fn()} />)
    await expect.element(screen.getByText('Ei design ta chai')).toBeVisible()
    expect(isImageOnlyMessage(captioned)).toBe(false)
    expect(copyableMessageText(captioned)).toBe('Ei design ta chai')
  })
  it('bubble is select-none and right-click/long-press menu wins over browser callout', async () => {
    const onLongPress = vi.fn()
    const screen = await render(<MessageBody message={message} onReply={vi.fn()} onLongPress={onLongPress} />)
    const bubble = screen.getByText('Hello').element().closest('span.group') as HTMLElement
    expect(bubble.className).toContain('select-none')
    expect(bubble.className).toContain('[-webkit-touch-callout:none]')
    const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    bubble.dispatchEvent(ev)
    expect(ev.defaultPrevented).toBe(true)
    expect(onLongPress).toHaveBeenCalledWith(message)
  })
})

describe('voice player (Boss 2026-12-16)', () => {
  it('legacy kind=audio with no mime renders the player, not a file card', async () => {
    const legacy = {
      id: 'm3', body: '[audio]', kind: 'inbound',
      attachment: { kind: 'audio', url: '/uploads/voice.mp4', status: 'ok' },
    } as unknown as InboxMessage
    const screen = await render(<MessageBody message={legacy} onReply={vi.fn()} />)
    await expect.element(screen.getByRole('button', { name: 'Play voice message' })).toBeVisible()
    await expect.element(screen.getByRole('slider', { name: 'Seek voice message' })).toBeVisible()
    expect(document.body.textContent).not.toContain('Document')
    expect(document.querySelector('a[href*="voice.mp4"]')).toBeNull()
  })

  it('play/pause, seek, speed cycle; clicks never reach the bubble', async () => {
    const play = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockImplementation(function (this: HTMLMediaElement) {
        this.dispatchEvent(new Event('play'))
        return Promise.resolve()
      })
    const pause = vi
      .spyOn(HTMLMediaElement.prototype, 'pause')
      .mockImplementation(function (this: HTMLMediaElement) {
        this.dispatchEvent(new Event('pause'))
      })
    try {
      const onBubbleClick = vi.fn()
      // A real (silent) WAV blob so the element does not error out
      // from a 404 before the click lands.
      const wav = new Uint8Array(44 + 16000)
      const view = new DataView(wav.buffer)
      const ascii = (offset: number, text: string) => {
        for (let i = 0; i < text.length; i++) wav[offset + i] = text.charCodeAt(i)
      }
      ascii(0, 'RIFF'); view.setUint32(4, 36 + 16000, true); ascii(8, 'WAVEfmt ')
      view.setUint32(16, 16, true); view.setUint16(20, 1, true)
      view.setUint16(22, 1, true); view.setUint32(24, 8000, true)
      view.setUint32(28, 16000, true); view.setUint16(32, 2, true)
      view.setUint16(34, 16, true); ascii(36, 'data'); view.setUint32(40, 16000, true)
      const src = URL.createObjectURL(new Blob([wav], { type: 'audio/wav' }))
      const screen = await render(
        <span onClick={onBubbleClick}>
          <VoicePlayer src={src} />
        </span>,
      )
      const audio = document.querySelector('audio') as HTMLAudioElement
      Object.defineProperty(audio, 'duration', { value: 12, configurable: true })
      audio.dispatchEvent(new Event('loadedmetadata'))
      await expect.element(screen.getByText(/0:00 \/ 0:12/)).toBeVisible()

      await screen.getByRole('button', { name: 'Play voice message' }).click()
      expect(play).toHaveBeenCalled()
      await expect
        .element(screen.getByRole('button', { name: 'Pause voice message' }))
        .toBeVisible()
      expect(onBubbleClick).not.toHaveBeenCalled()

      const slider = screen.getByRole('slider', { name: 'Seek voice message' })
      const sliderEl = slider.element() as HTMLInputElement
      // Native setter so React's value tracker sees a real change.
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(
        sliderEl,
        '0.5',
      )
      sliderEl.dispatchEvent(new Event('input', { bubbles: true }))
      sliderEl.dispatchEvent(new Event('change', { bubbles: true }))
      expect(audio.currentTime).toBe(0.5)

      await screen.getByRole('button', { name: 'Playback speed 1×' }).click()
      await expect
        .element(screen.getByRole('button', { name: 'Playback speed 1.5×' }))
        .toBeVisible()
      expect(audio.playbackRate).toBe(1.5)
      await screen.getByRole('button', { name: 'Playback speed 1.5×' }).click()
      await expect
        .element(screen.getByRole('button', { name: 'Playback speed 2×' }))
        .toBeVisible()

      await screen.getByRole('button', { name: 'Pause voice message' }).click()
      expect(pause).toHaveBeenCalled()
      await expect
        .element(screen.getByRole('button', { name: 'Play voice message' }))
        .toBeVisible()
    } finally {
      play.mockRestore()
      pause.mockRestore()
    }
  })

  it('honest error state when the audio cannot load', async () => {
    const screen = await render(<VoicePlayer src='/uploads/missing.m4a' />)
    const audio = document.querySelector('audio') as HTMLAudioElement
    audio.dispatchEvent(new Event('error'))
    await expect
      .element(screen.getByText('This voice message could not be played.'))
      .toBeVisible()
  })
})
