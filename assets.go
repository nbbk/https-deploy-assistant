package main

import "embed"

//go:embed web/index.html web/core.js web/app.js web/styles.css providers/catalog.json
var webFiles embed.FS
