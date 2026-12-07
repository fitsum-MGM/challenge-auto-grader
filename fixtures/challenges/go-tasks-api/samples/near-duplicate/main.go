package main

import (
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"strings"
	"sync"
)

// todoItem mirrors a stored task record.
type todoItem struct {
	ID    string `json:"id"`
	Title string `json:"title"`
}

type itemRepository struct {
	lock   sync.RWMutex
	seq    int
	items  map[string]todoItem
	keys   []string
}

func createItemRepo() *itemRepository {
	return &itemRepository{
		items: make(map[string]todoItem),
	}
}

func (repo *itemRepository) insert(label string) todoItem {
	repo.lock.Lock()
	defer repo.lock.Unlock()
	repo.seq++
	key := fmt.Sprintf("task-%d", repo.seq)
	record := todoItem{ID: key, Title: label}
	repo.items[key] = record
	repo.keys = append(repo.keys, key)
	return record
}

func (repo *itemRepository) all() []todoItem {
	repo.lock.RLock()
	defer repo.lock.RUnlock()
	out := make([]todoItem, 0, len(repo.keys))
	for _, key := range repo.keys {
		out = append(out, repo.items[key])
	}
	return out
}

func (repo *itemRepository) find(key string) (todoItem, bool) {
	repo.lock.RLock()
	defer repo.lock.RUnlock()
	record, found := repo.items[key]
	return record, found
}

func respondJSON(w http.ResponseWriter, code int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(payload)
}

// NewMux configures the HTTP routes.
func NewMux() http.Handler {
	repo := createItemRepo()
	router := http.NewServeMux()

	router.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		respondJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})

	router.HandleFunc("POST /tasks", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Title string `json:"title"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			respondJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_json"})
			return
		}
		clean := strings.TrimSpace(body.Title)
		if clean == "" {
			respondJSON(w, http.StatusBadRequest, map[string]string{"error": "title_required"})
			return
		}
		saved := repo.insert(clean)
		respondJSON(w, http.StatusCreated, saved)
	})

	router.HandleFunc("GET /tasks", func(w http.ResponseWriter, r *http.Request) {
		respondJSON(w, http.StatusOK, repo.all())
	})

	router.HandleFunc("GET /tasks/{id}", func(w http.ResponseWriter, r *http.Request) {
		key := r.PathValue("id")
		record, found := repo.find(key)
		if !found {
			respondJSON(w, http.StatusNotFound, map[string]string{"error": "not_found"})
			return
		}
		respondJSON(w, http.StatusOK, record)
	})

	return router
}

func main() {
	log.Fatal(http.ListenAndServe(":8080", NewMux()))
}
