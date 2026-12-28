import { useMemo, useSyncExternalStore } from 'react'

export function useMediaQuery(query: string) {
  const store = useMemo(() => {
    const media = window.matchMedia(query)
    return {
      subscribe(notify: () => void) {
        media.addEventListener('change', notify)
        return () => media.removeEventListener('change', notify)
      },
      matches: () => media.matches
    }
  }, [query])
  return useSyncExternalStore(store.subscribe, store.matches, () => false)
}
