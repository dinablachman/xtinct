import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource/karla/latin-400.css'
import '@fontsource/karla/latin-700.css'
import '@fontsource/inter/latin-400.css'
import '@fontsource/inter/latin-700.css'
import '@fontsource/montserrat/latin-400.css'
import '@fontsource/montserrat/latin-600.css'
import '@fontsource/montserrat/latin-700.css'
import '@fontsource/roboto/latin-400.css'
import '@fontsource/roboto/latin-700.css'
import '@fontsource/mona-sans/latin-400.css'
import '@fontsource/mona-sans/latin-700.css'
import '@fontsource/mona-sans/latin-800.css'
import './index.css'
import App from './App.jsx'

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
