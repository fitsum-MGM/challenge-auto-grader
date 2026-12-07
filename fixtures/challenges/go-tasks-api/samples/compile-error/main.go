package main

import "net/http"

func NewMux() http.Handler {
	return missingHandler()
}

func main() {
	_ = http.ListenAndServe(":8080", NewMux())
}
