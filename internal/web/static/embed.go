package static

import "embed"

//go:embed index.html app.css app.js vendor/*
var FS embed.FS
