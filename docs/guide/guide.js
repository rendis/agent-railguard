const spanish = new URLSearchParams(location.search).get("lang") === "es"
const lang = spanish ? "es" : "en"
document.documentElement.lang = lang
document.querySelector(`.languages [hreflang="${lang}"]`).setAttribute("aria-current", "page")
if (spanish) {
  document.title = "Railguard · Guía a tu agente. Verifica el código."
  document.querySelectorAll("[data-es]").forEach(element => {
    element.textContent = element.dataset.es
  })
  document.querySelector('meta[name="description"]').content = document.querySelector(".hero p").textContent
}

const harness = document.querySelector("#harness")
const target = document.querySelector("#target")
const copies = document.querySelectorAll(".copy")
const statusMessage = document.querySelector('[role="status"]')
function updatePlan() {
  target.textContent = harness.value
  copies[1].classList.remove("copied")
}
harness.addEventListener("change", updatePlan)
window.addEventListener("pageshow", updatePlan)
if (spanish) {
  harness.ariaLabel = "Herramienta"
  copies[0].ariaLabel = "Copiar instalación"
  copies[1].ariaLabel = "Copiar configuración"
}

for (const copy of copies) {
  let timeout
  copy.addEventListener("click", async () => {
    clearTimeout(timeout)
    try {
      await navigator.clipboard.writeText(copy.previousElementSibling.textContent)
      copy.classList.add("copied")
      statusMessage.textContent = spanish ? "Copiado" : "Copied"
    } catch {
      statusMessage.textContent = spanish ? "Copia el comando manualmente." : "Copy the command manually."
      statusMessage.classList.remove("sr-only")
    }
    timeout = setTimeout(() => {
      copy.classList.remove("copied")
      statusMessage.textContent = ""
      statusMessage.classList.add("sr-only")
    }, 1800)
  })
}

const video = document.querySelector("video")
const steps = Array.from(document.querySelectorAll(".steps button"))
const play = document.querySelector("#play")
const seek = document.querySelector('input[type="range"]')
const time = document.querySelector("#elapsed")
const expand = document.querySelector("#expand")
const terminal = document.querySelector(".terminal")

function showPosition() {
  const seconds = video.currentTime
  const active = steps.findLast(step => seconds >= Number(step.dataset.start))
  steps.forEach(step => {
    if (step === active) step.setAttribute("aria-current", "step")
    else step.removeAttribute("aria-current")
  })
  seek.value = seconds
  time.textContent = "0:" + String(Math.floor(seconds)).padStart(2, "0")
  seek.setAttribute("aria-valuetext", time.textContent)
}

function showPlayback() {
  play.ariaLabel = video.paused ? (spanish ? "Reproducir" : "Play") : (spanish ? "Pausar" : "Pause")
  play.classList.toggle("playing", !video.paused)
}

function togglePlayback() {
  if (video.paused) video.play()
  else video.pause()
}

function playFrom(seconds) {
  video.currentTime = seconds
  video.play()
}

video.addEventListener("timeupdate", showPosition)
video.addEventListener("play", showPlayback)
video.addEventListener("pause", showPlayback)
video.addEventListener("click", togglePlayback)
play.addEventListener("click", togglePlayback)
seek.ariaLabel = spanish ? "Posición del vídeo" : "Video position"
seek.addEventListener("input", () => { video.currentTime = seek.valueAsNumber })
document.querySelector("#watch").addEventListener("click", () => playFrom(0))
steps.forEach(step => step.addEventListener("click", () => playFrom(Number(step.dataset.start))))
showPlayback()
showPosition()

const theater = document.querySelector("dialog")
const expandLabel = spanish ? "Ampliar vídeo" : "Expand video"
expand.ariaLabel = expandLabel
expand.addEventListener("click", () => {
  if (theater.open) return theater.close()
  theater.append(terminal)
  expand.ariaLabel = spanish ? "Cerrar vídeo ampliado" : "Close expanded video"
  theater.showModal()
})
theater.addEventListener("close", () => {
  theater.after(terminal)
  expand.ariaLabel = expandLabel
  expand.focus({ preventScroll: true })
})
