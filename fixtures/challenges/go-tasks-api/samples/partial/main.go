package main

import (
	"encoding/json"
	"log"
	"net/http"
)

type partialTask struct {
	ID    string `json:"id"`
	Title string `json:"title"`
}

func NewMux() http.Handler {
	mux := http.NewServeMux()
    tasks := make([]partialTask, 0)

	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})

	mux.HandleFunc("POST /tasks", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Title string `json:"title"`
		}
        _ = json.NewDecoder(r.Body).Decode(&body)
        item := partialTask{ID: "1", Title: body.Title}
        tasks = append(tasks, item)
        w.Header().Set("Content-Type", "application/json")
        w.WriteHeader(http.StatusCreated)
        _ = json.NewEncoder(w).Encode(item)
	})

	mux.HandleFunc("GET /tasks", func(w http.ResponseWriter, r *http.Request) {
        w.Header().Set("Content-Type", "application/json")
        w.WriteHeader(http.StatusOK)
        _ = json.NewEncoder(w).Encode(tasks)
	})

	return mux
}

func main() {
	log.Fatal(http.ListenAndServe(":8080", NewMux()))
}
