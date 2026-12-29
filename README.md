# StudyCircle

A collaborative classroom web application where students join via a special class code, upload their avatar photos, see which classmates are online in real time, share assignments on a calendar (via student uploads or classroom API sync), chat in subject channels, co-edit shared documents, and whiteboard together.

## Subjects Included
- **Greek**
- **Math**
- **History**
- **ELA**
- **Science**
- **Technology**

## Core Features
- **Google Sign-In & Special Class-Code Signup:** Join an existing class with a code (e.g., `OAK-7B-2026`) or create a new class code to share with classmates.
- **Custom Avatar Upload:** Upload and crop a profile photo (or pick a color preset) displayed across the online roster, profile card, and live chat.
- **Shared Assignment Calendar:** Switch between Calendar and List views, filter by subject or source, upload assignments directly, or sync assignments via the Classroom API connector (`/api/classes/:classId/pull-assignments`).
- **Live Class Chat & Online Presence:** Real-time subject channels (`#all-class`, `#greek`, `#math`, `#history`, `#ela`, `#science`, `#technology`) and live online status indicators.
- **Collaborative Shared Documents:** Co-edit formatted class study documents with live updates, XSS-safe preview, and revision history.
- **Collaborative Whiteboard:** Real-time shared canvas with pen, eraser, text, shapes, colors, brush sizes, undo/clear, and starter templates (Math Fractions, Science Food Web, Technology Flowchart).

## Local Development

```bash
npm install
npm run build
npm start
```

Open `http://localhost:8080` in your browser.
