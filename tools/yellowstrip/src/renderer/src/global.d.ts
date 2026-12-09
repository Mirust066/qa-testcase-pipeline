import type { YStripApi } from '../../preload/index'

declare global {
  interface Window {
    ystrip: YStripApi
  }
}

export {}
