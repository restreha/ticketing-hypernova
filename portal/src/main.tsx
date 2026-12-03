import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, NavLink, Route, Routes } from 'react-router-dom';
import { getSession, logout, onSession, Session } from './api';
import { AuditPage } from './pages/Audit';
import { EventCreatePage } from './pages/EventCreate';
import { EventDetailPage } from './pages/EventDetail';
import { EventsPage } from './pages/Events';
import { IncidentsPage } from './pages/Incidents';
import { LoginPage } from './pages/Login';
import './styles.css';

function App() {
  const [session, setSession] = useState<Session | null>(getSession());
  useEffect(() => {
    const off = onSession(setSession);
    return () => void off();
  }, []);

  if (!session) return <LoginPage />;
  return (
    <div className="layout">
      <header className="topbar">
        <div className="brand">Ticketing · Portal</div>
        <nav>
          <NavLink to="/events">Eventos</NavLink>
          <NavLink to="/incidents">Incidentes</NavLink>
          <NavLink to="/audit">Auditoría</NavLink>
        </nav>
        <div className="who">
          <span>
            {session.user.fullName} <small>({session.user.role})</small>
          </span>
          <button className="link" onClick={() => void logout()}>
            Salir
          </button>
        </div>
      </header>
      <main className="content">
        <Routes>
          <Route path="/" element={<Navigate to="/events" replace />} />
          <Route path="/events" element={<EventsPage />} />
          <Route path="/events/new" element={<EventCreatePage />} />
          <Route path="/events/:id/*" element={<EventDetailPage />} />
          <Route path="/incidents" element={<IncidentsPage />} />
          <Route path="/audit" element={<AuditPage />} />
          <Route path="*" element={<Navigate to="/events" replace />} />
        </Routes>
      </main>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </StrictMode>,
);
