import type { BrowserPlugin } from '../../src/client/plugin-api.js'
import {
  CHAT_SEARCH_NEXT_ACTION,
  CHAT_SEARCH_OPEN_ACTION,
  CHAT_SEARCH_PREVIOUS_ACTION,
} from './chat-search-api.js'
import type {} from './hotkeys-api.js'

const chatSearchHotkeys: BrowserPlugin = (ctx) => {
  ctx.clientHotkeys.registerAction(ctx, {
    id: CHAT_SEARCH_OPEN_ACTION,
    label: 'Find in chat',
    detail: 'Search messages inside the focused chat pane.',
    category: 'Navigation',
    binding: { kind: 'leader', key: '/' },
    aliases: [{ kind: 'global', key: 'f', meta: true }],
    enabled: () => ctx.clientChatSearch.canOpenFocused(),
    run: () => ctx.clientChatSearch.openFocused(),
  })

  ctx.clientHotkeys.registerAction(ctx, {
    id: CHAT_SEARCH_NEXT_ACTION,
    label: 'Next chat match',
    detail: 'Jump to the next search match in the focused chat.',
    category: 'Navigation',
    binding: { kind: 'global', key: 'g', meta: true },
    repeat: true,
    enabled: () => ctx.clientChatSearch.isOpenFocused(),
    run: () => ctx.clientChatSearch.stepFocused(1),
  })

  ctx.clientHotkeys.registerAction(ctx, {
    id: CHAT_SEARCH_PREVIOUS_ACTION,
    label: 'Previous chat match',
    detail: 'Jump to the previous search match in the focused chat.',
    category: 'Navigation',
    binding: { kind: 'global', key: 'g', meta: true, shift: true },
    repeat: true,
    enabled: () => ctx.clientChatSearch.isOpenFocused(),
    run: () => ctx.clientChatSearch.stepFocused(-1),
  })
}

chatSearchHotkeys.inject = ['clientHotkeys', 'clientChatSearch']

export default chatSearchHotkeys
