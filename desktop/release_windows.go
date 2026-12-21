package main

import (
	"day-on-display/desktop/internal/channel"
	"day-on-display/desktop/internal/install"
	"log"
)

type releaseView = channel.News

func (s *desktopSession) loadRelease(r install.Record, data string) {
	s.release.Store(channel.InstalledNews(r, data))
}
func (s *desktopSession) readRelease(operation string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.exiting {
		s.updateOps.Go(func() { s.saveRelease(operation) })
	}
}
func (s *desktopSession) saveRelease(operation string) {
	n := s.release.Load()
	if n == nil || !n.Unread || n.Operation != operation {
		return
	}
	if err := n.MarkRead(); err != nil {
		log.Print("Не удалось сохранить отметку о прочтении выпуска")
		return
	}
	next := *n
	next.Unread = false
	s.release.CompareAndSwap(n, &next)
}
