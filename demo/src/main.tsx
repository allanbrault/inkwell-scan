import { createRoot } from 'react-dom/client'
import { App } from './App'
import './style.css'

// No StrictMode: its double-run of effects would load every model twice.
createRoot(document.getElementById('root')!).render(<App />)
