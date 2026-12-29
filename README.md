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
- **Google Sign-In & Special Class-Code Signup:** Join an existing class with a code (e.g., `OAK-7B-2026`) or create a new class with a custom school name, optional school logo, and class code.
- **School Branding & Class Roles (Admins & Participants):** The class creator automatically becomes a **Class Admin** and can designate other classmates as Admins. Class Admins can customize the school name, upload or change the school logo (shown live in the sidebar, topbar, and invites), manage Admin/Participant roles, and moderate class items.
- **Invite Friends by Email & Link:** Share a pre-filled email notification (via Gmail API with explicit confirmation, Gmail Web, or your default email app) containing your special class code and a direct `?code=...` join link, and track when invited friends join the class.
- **Custom Avatar Upload:** Upload and crop a profile photo (or pick a color preset) displayed across the online roster, profile card, and live chat.
- **Shared Assignment Calendar:** Switch between Calendar and List views, filter by subject or source, upload assignments directly, or pull assignments from **Google Classroom** or **Schoology** (via iCal `.ics` / `webcal://` or JSON feed URLs, with built-in step-by-step instructions).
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

### Optional: Direct In-App Gmail Sending
To enable direct one-click Gmail API delivery inside the **Invite Friends** modal (in addition to the built-in **Open in Gmail**, **Email App**, and **Copy Join Link** options), set `VITE_GOOGLE_CLIENT_ID` in `.env` before running `npm run build`.

