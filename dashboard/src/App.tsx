import { Route, Routes } from 'react-router-dom';
import { lazy, Suspense } from 'react';

const Home = lazy(async () => ({
    default: (await import('@/pages/Home')).Home,
}));
const GuildDetail = lazy(async () => ({
    default: (await import('@/pages/GuildDetail')).GuildDetail,
}));
const Admin = lazy(async () => ({
    default: (await import('@/pages/Admin')).Admin,
}));

function App() {
    return (
        <Suspense fallback={<p role="status">Loading dashboard…</p>}>
            <Routes>
                <Route path="/" element={<Home />} />
                <Route path="/guilds/:guildLinkId" element={<GuildDetail />} />
                <Route path="/admin" element={<Admin />} />
            </Routes>
        </Suspense>
    );
}

export default App;
