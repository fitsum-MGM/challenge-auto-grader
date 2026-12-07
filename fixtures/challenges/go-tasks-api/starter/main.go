package main

import (
	"log"
	"net/http"
)

// NewMux builds the HTTP handler for the tasks API.
func NewMux() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotImplemented)
	})
	return mux
}

func main() {
	log.Fatal(http.ListenAndServe(":8080", NewMux()))
}
