# Monei · Vista

Muestra HTML autónoma de Monei (diseño Buddy/MonAI) con el pase HIG y la capa "aprende":
tipo de gasto → presupuesto con memoria, todo guardado en el dispositivo (localStorage), Jorge y Heiry
como personas editables. Datos de ejemplo ficticios; sin cuenta ni nube. Se regenera con
`build_hig.py` + `build_learn.py` (brain, `01_ClaudeBrain/projects/`).

## Tests

Sync (two simulated phones against a simulated backend; no server, no port, nothing leaves the machine):

    cd tests && npm i puppeteer-core && node sync.test.js

`node sync.test.js --file <other index.html>` runs the same cases against another build
(on `main` before the sync fix it fails: it reproduces the original data loss).
