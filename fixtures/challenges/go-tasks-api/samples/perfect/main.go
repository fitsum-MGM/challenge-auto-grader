package main

import (
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"strings"
	"sync"
)

type task struct {
	ID    string `json:"id"`
	Title string `json:"title"`
}

type taskStore struct {
	mu     sync.RWMutex
	nextID int
	tasks  map[string]task
	order  []string
}

func newTaskStore() *taskStore {
	return &taskStore{
		tasks: make(map[string]task),
	}
}

func (s *taskStore) create(title string) task {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.nextID++
	id := fmt.Sprintf("task-%d", s.nextID)
	t := task{ID: id, Title: title}
	s.tasks[id] = t
	s.order = append(s.order, id)
	return t
}

func (s *taskStore) list() []task {
	s.mu.RLock()
	defer s.mu.RUnlock()
	result := make([]task, 0, len(s.order))
	for _, id := range s.order {
		result = append(result, s.tasks[id])
	}
	return result
}

func (s *taskStore) get(id string) (task, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	t, ok := s.tasks[id]
	return t, ok
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// NewMux builds the HTTP handler for the tasks API.
func NewMux() http.Handler {
	store := newTaskStore()
	mux := http.NewServeMux()

	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})

	mux.HandleFunc("POST /tasks", func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			Title string `json:"title"`
		}
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_json"})
			return
		}
		title := strings.TrimSpace(input.Title)
		if title == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "title_required"})
			return
		}
		created := store.create(title)
		writeJSON(w, http.StatusCreated, created)
	})

	mux.HandleFunc("GET /tasks", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, store.list())
	})

	mux.HandleFunc("GET /tasks/{id}", func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		t, ok := store.get(id)
		if !ok {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "not_found"})
			return
		}
		writeJSON(w, http.StatusOK, t)
	})

	return mux
}

func main() {
	log.Fatal(http.ListenAndServe(":8080", NewMux()))
}
