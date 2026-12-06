# ShipShift AI

A simple, beginner-friendly full-stack web app for the **Shipment Exception Report and Customer Update Workflow** college case study.

## Project Structure
- `backend/` — Node.js + Express API (`server.js`) that calls the Google Gemini API using `@google/genai`
- `frontend/` — React.js + Vite dashboard (`src/App.jsx`)
- `sample_shipment_data.csv` — 30-row synthetic shipment dataset
- `.env.example` — Template for your backend API key and model IDs

## Setup & Run Commands

1. **Install dependencies** (from the project root):
   ```bash
   npm run install:all
   ```

2. **Configure your Gemini API key & models:**
   ```bash
   cp .env.example .env
   ```
   Open `.env` and set:
   ```env
   GEMINI_API_KEY=your_actual_api_key_here
   GEMINI_FLASH_MODEL=gemini-3.5-flash
   GEMINI_FLASH_LITE_MODEL=gemini-3.5-flash-lite
   PORT=3001
   ```

3. **Start both frontend and backend:**
   ```bash
   npm run dev
   ```
   - **Frontend:** http://localhost:5173
   - **Backend:** http://localhost:3001

4. **Build frontend for production (optional):**
   ```bash
   npm run build
   ```
