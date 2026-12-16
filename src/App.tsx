import { initials } from "./identity";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  ArrowDownToLine,
  ArrowUpRight,
  ChevronRight,
  CircleHelp,
  FileText,
  History as HistoryIcon,
  ClipboardList,
  Images,
  Inbox,
  LayoutDashboard,
  LogOut,
  Menu,
  Search,
  Settings2,
  ShieldCheck,
  UsersRound,
  UserRound,
  X,
  BarChart3,
  ContactRound,
  MessageCircle,
} from "lucide-react";
import { api, post, errorText, dateTime } from "./api";
import { useVisiblePolling } from "./useVisiblePolling";
import { Loading, Notice, Status } from "./components/Common";
import Login from "./pages/Login";
import Overview from "./pages/Overview";
import Contracts from "./pages/Contracts";
import Technical from "./pages/Technical";
import Leads from "./pages/Leads";
import Wordstat from "./pages/Wordstat";
import History from "./pages/History";
import Settings from "./pages/Settings";
import Accounts from "./pages/Accounts";
import Cabinet from "./pages/Cabinet";
import Statistics from "./pages/Statistics";
import DocsCustomers from "./pages/DocsCustomers";
import type { Dashboard, Job, Page, System, Session } from "./types";
const PhotoBank = lazy(() => import("./features/photo-bank/PhotoBank"));
const Dzen = lazy(() => import("./pages/Dzen"));
const VisitControl = lazy(() => import("./features/visit-control/VisitControl"));
const navigation = [
  { id: "cabinet", label: "Мой кабинет", icon: UserRound },
  { id: "overview", label: "Обзор", icon: LayoutDashboard },
  {
    id: "contracts",
    label: "Договоры",
    icon: FileText,
    group: "СЕРВИСЫ КОМПАНИИ",
  },
  { id: "photo-bank", label: "Фотобанк", icon: Images },
  { id: "technical", label: "Техотдел", icon: ClipboardList },
  { id: "leads", label: "Заявки", icon: Inbox },
  { id: "docs-customers", label: "Клиенты BoykovDocs", icon: ContactRound },
  { id: "statistics", label: "Статистика", icon: BarChart3 },
  { id: "wordstat", label: "Wordstat", icon: Search },
  { id: "dzen", label: "Комментарии Дзена", icon: MessageCircle },
  {
    id: "history",
    label: "История задач",
    icon: HistoryIcon,
    group: "ПРОСТРАНСТВО",
  },
  { id: "settings", label: "Подключения", icon: Settings2 },
  { id: "accounts", label: "Аккаунты", icon: UsersRound },
] as const;
function getPage(): Page {
  const hash = location.hash.slice(1);
  if (hash === "technical-visits") return "technical-visits";
  return navigation.find((item) => item.id === hash)?.id ?? "overview";
}
const emptyDashboard: Dashboard = {
  events: [],
  documentsAvailable: true,
  stats: { documents: 0, batches: 0, active: 0 },
};
function isDashboard(data: Dashboard) {
  return (
    Array.isArray(data?.events) &&
    typeof data.documentsAvailable === "boolean" &&
    Number.isFinite(data.stats?.documents) &&
    Number.isFinite(data.stats?.batches) &&
    Number.isFinite(data.stats?.active) &&
    data.events.every(
      (job) =>
        typeof job?.title === "string" &&
        typeof job.createdAt === "string" &&
        Number.isFinite(Date.parse(job.createdAt)),
    )
  );
}

function isSystem(data: System) {
  return (
    typeof data?.documents?.available === "boolean" &&
    typeof data.documents.aiConfigured === "boolean" &&
    typeof data.wordstat?.configured === "boolean"
  );
}
export default function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [page, setPage] = useState<Page>(getPage);
  const [dzenVisited, setDzenVisited] = useState(page === "dzen");
  useEffect(() => {
    if (page === "dzen") setDzenVisited(true);
  }, [page]);
  const [requestedLead, setRequestedLead] = useState<string | null>(null);
  const [dashboard, setDashboard] = useState<Dashboard>(emptyDashboard);
  const [system, setSystem] = useState<System | null>(null);
  const [initialError, setInitialError] = useState("");
  const [error, setError] = useState("");
  const [mobile, setMobile] = useState(false);
  const [selectedBatch, setSelectedBatch] = useState<string | null>(null);
  const [selectedJob, setSelectedJob] = useState<Job | null>(null);
  const [jobError, setJobError] = useState("");
  const modalRef = useRef<HTMLDialogElement>(null);
  const sessionRef = useRef(false);
  const checkSession = useCallback(async () => {
    try {
      const value = await api<Session>(
        "/auth/session",
        {},
        (data) =>
          typeof data?.authenticated === "boolean" &&
          typeof data.configured === "boolean",
      );
      setSession(value);
      setInitialError("");
    } catch (error) {
      setInitialError(errorText(error));
    }
  }, []);
  const loadWorkspace = useCallback(async (signal: AbortSignal) => {
    const [dashboardResult, systemResult] = await Promise.allSettled([
      api<Dashboard>("/dashboard", { signal }, isDashboard),
      api<System>("/system", { signal }, isSystem),
    ]);
    if (!sessionRef.current || signal.aborted) return;
    if (dashboardResult.status === "fulfilled")
      setDashboard(dashboardResult.value);
    if (systemResult.status === "fulfilled") setSystem(systemResult.value);
    const failure = [dashboardResult, systemResult].find(
      (result) => result.status === "rejected",
    );
    setError(failure ? errorText(failure.reason) : "");
  }, []);
  useEffect(() => {
    void checkSession();
    const listener = () => {
      sessionRef.current = false;
      setSession((s) => ({
        configured: s?.configured ?? true,
        authenticated: false,
      }));
    };
    window.addEventListener("session-expired", listener);
    return () => window.removeEventListener("session-expired", listener);
  }, [checkSession]);
  useEffect(() => {
    const listener = () => setPage(getPage());
    window.addEventListener("hashchange", listener);
    return () => window.removeEventListener("hashchange", listener);
  }, []);
  useEffect(() => {
    sessionRef.current = Boolean(session?.authenticated);
    if (!session?.authenticated) return;
    if (session.account?.id && getPage() === "overview") {
      location.hash = "cabinet";
      setPage("cabinet");
    }
  }, [session?.authenticated, session?.account?.id]);
  const refresh = useVisiblePolling(
    Boolean(session?.authenticated),
    10000,
    loadWorkspace,
  );
  useEffect(() => {
    if (
      session?.authenticated &&
      ((session.account?.role !== "admin" && page === "accounts") ||
        (session.account?.role === "sales" && page === "photo-bank"))
    ) {
      location.hash = "leads";
      setPage("leads");
    }
  }, [session, page]);
  const canUsePhotos =
    session?.account?.role === "admin" || session?.account?.role === "shared";
  function navigate(next: Page) {
    location.hash = next;
    setPage(next);
    setMobile(false);
    window.scrollTo({ top: 0, behavior: "instant" });
  }
  function searchHistory() {
    navigate("history");
    setTimeout(() => document.getElementById("history-search")?.focus(), 80);
  }
  useEffect(() => {
    const listener = (e: KeyboardEvent) => {
      if (
        (e.ctrlKey || e.metaKey) &&
        e.key === "k" &&
        sessionRef.current &&
        !document.querySelector("dialog[open]")
      ) {
        e.preventDefault();
        location.hash = "history";
        setPage("history");
        setTimeout(
          () => document.getElementById("history-search")?.focus(),
          80,
        );
      }
    };
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);
  async function logout() {
    try {
      await post("/auth/logout", {});
      sessionRef.current = false;
      setSession((s) => ({
        configured: s?.configured ?? true,
        authenticated: false,
      }));
      setDashboard(emptyDashboard);
      setSystem(null);
      setSelectedJob(null);
    } catch (error) {
      setError(errorText(error));
    }
  }
  async function openJob(job: Job) {
    if (job.service === "wordstat") {
      setSelectedBatch(job.id);
      navigate("wordstat");
      return;
    }
    setSelectedJob(job);
    setJobError("");
    try {
      const full = await api<Job>(`/contracts/jobs/${job.id}`);
      setSelectedJob((current) =>
        current?.id === job.id ? { ...full, service: "contracts" } : current,
      );
    } catch (error) {
      setJobError(errorText(error));
    }
  }
  useEffect(() => {
    if (selectedJob && !modalRef.current?.open) modalRef.current?.showModal();
  }, [selectedJob]);
  if (!session)
    return (
      <div className="startup">
        {initialError ? (
          <div>
            <Notice tone="error">
              Не удалось подключиться к серверу. {initialError}
            </Notice>
            <button className="button primary" onClick={checkSession}>
              Повторить
            </button>
          </div>
        ) : (
          <Loading />
        )}
      </div>
    );
  if (!session.authenticated)
    return <Login configured={session.configured} onLogin={checkSession} />;
  const isVisitPage = page === "technical-visits";
  const activeSection = isVisitPage ? "technical" : page;
  const today = new Intl.DateTimeFormat("ru", {
    day: "numeric",
    month: "long",
    timeZone: "Europe/Moscow",
  }).format(new Date());
  return (
    <div className="app-shell">
      {mobile && (
        <button
          className="sidebar-overlay"
          aria-label="Закрыть меню"
          onClick={() => setMobile(false)}
        />
      )}
      <aside className={`sidebar ${mobile ? "mobile-open" : ""}`}>
        <a
          className="wordmark"
          href="#overview"
          onClick={() => navigate("overview")}
        >
          boykov<span>.</span>services
        </a>
        <div className="workspace-label">
          <span className="workspace-symbol">BG</span>
          <span>
            БОЙКОВ ГРУПП<small>Рабочее пространство</small>
          </span>
          <ShieldCheck size={16} />
        </div>
        <nav aria-label="Главная навигация">
          {navigation
            .filter(
              (item) =>
                (item.id !== "photo-bank" || canUsePhotos) &&
                (item.id !== "accounts" || session.account?.role === "admin"),
            )
            .map((item) => (
              <div key={item.id}>
                {"group" in item && (
                  <div className="nav-group">{item.group}</div>
                )}
                <button
                  className={`nav-item ${activeSection === item.id ? "active" : ""}`}
                  onClick={() => navigate(item.id)}
                  aria-current={
                    activeSection === item.id
                      ? isVisitPage
                        ? "location"
                        : "page"
                      : undefined
                  }
                >
                  <item.icon size={19} strokeWidth={1.7} />
                  <span>{item.label}</span>
                  {item.id === "leads" && Boolean(dashboard.stats.newLeads) && (
                    <span
                      className="nav-counter"
                      aria-label={`Новых заявок: ${dashboard.stats.newLeads}`}
                    >
                      {dashboard.stats.newLeads}
                    </span>
                  )}
                  {activeSection === item.id && <span className="nav-dot" />}
                </button>
              </div>
            ))}
        </nav>
        <div className="sidebar-bottom">
          <div className="sidebar-note">
            <span>Единый доступ к инструментам</span>
            <p>Больше времени на важное.</p>
            <span className="sidebar-mini-art" aria-hidden="true">
              ✳
            </span>
          </div>
          <button className="help-link" onClick={() => navigate("settings")}>
            <CircleHelp size={17} />
            Как всё подключить
            <ArrowUpRight size={15} />
          </button>
          <div className="team-profile">
            <span className="avatar">
              {session.account?.role === "shared"
                ? "Б"
                : initials(session.account?.name)}
            </span>
            <span>
              {session.account?.role === "shared"
                ? "Команда Бойков"
                : session.account?.name}
              <small>
                {session.account?.role === "admin"
                  ? "Администратор"
                  : session.account?.role === "sales"
                    ? "Отдел продаж"
                    : "Общий доступ"}
              </small>
            </span>
            <button
              className="icon-button"
              onClick={logout}
              aria-label="Выйти из пространства"
            >
              <LogOut size={18} />
            </button>
          </div>
        </div>
      </aside>
      <div className="main-shell">
        <header className="topbar">
          <div className="breadcrumb">
            <button
              className="icon-button mobile-menu"
              onClick={() => setMobile(true)}
              aria-label="Открыть меню"
            >
              <Menu size={22} />
            </button>
            {isVisitPage ? (
              <a
                className="breadcrumb-parent"
                href="#technical"
                onClick={() => navigate("technical")}
              >
                Техотдел
              </a>
            ) : (
              <span>Пространство</span>
            )}
            <ChevronRight size={13} aria-hidden="true" />
            <strong>
              {isVisitPage
                ? "Контроль объездов"
                : navigation.find((item) => item.id === page)?.label}
            </strong>
          </div>
          <div className="topbar-actions">
            <span className="today">{today}</span>
            <button className="global-search" onClick={searchHistory}>
              <Search size={16} />
              <span>Поиск по истории</span>
              <kbd>⌘ K</kbd>
            </button>
            <span
              className="top-avatar"
              aria-label={session.account?.name || "Команда"}
              title={session.account?.name}
            >
              {session.account?.role === "shared"
                ? "Б"
                : initials(session.account?.name)}
            </span>
          </div>
        </header>
        <main className="main-content">
          {error && (
            <Notice tone="error">
              {error}{" "}
              <button className="text-button" onClick={refresh}>
                Повторить
              </button>
            </Notice>
          )}
          <div hidden={page !== "cabinet"} className="page">
            <Cabinet
              active={page === "cabinet"}
              account={session.account}
              onOpenDocument={openJob}
              onOpenLead={(id) => {
                setRequestedLead(id);
                navigate("leads");
              }}
            />
          </div>
          <div hidden={page !== "overview"} className="page">
            <Overview
              canUsePhotos={canUsePhotos}
              dashboard={dashboard}
              system={system}
              navigate={navigate}
              onOpen={openJob}
            />
          </div>
          {canUsePhotos && page === "photo-bank" && (
            <div className="page">
              <Suspense fallback={<p>Загружаем фотобанк…</p>}>
                <PhotoBank />
              </Suspense>
            </div>
          )}
          <div hidden={page !== "contracts"} className="page">
            <Contracts
              system={system}
              onChange={refresh}
              active={page === "contracts"}
            />
          </div>
          <div hidden={page !== "technical"} className="page">
            <Technical onOpenVisits={() => navigate("technical-visits")} />
          </div>
          {isVisitPage && (
            <div className="page">
              <Suspense fallback={<Loading />}>
                <VisitControl />
              </Suspense>
            </div>
          )}
          <div hidden={page !== "docs-customers"} className="page">
            <DocsCustomers
              active={page === "docs-customers"}
              account={session.account}
            />
          </div>
          <div hidden={page !== "statistics"} className="page">
            <Statistics active={page === "statistics"} />
          </div>
          <div hidden={page !== "leads"} className="page">
            <Leads
              active={page === "leads"}
              onChange={refresh}
              account={session.account}
              requestedId={requestedLead}
              onRequestedOpen={() => setRequestedLead(null)}
            />
          </div>
          <div hidden={page !== "wordstat"} className="page">
            <Wordstat
              active={page === "wordstat"}
              system={system}
              selectedId={selectedBatch}
              onChange={refresh}
            />
          </div>
          <div hidden={page !== "dzen"} className="page">
            {(dzenVisited || page === "dzen") && (
              <Suspense fallback={<Loading />}>
                <Dzen active={page === "dzen"} />
              </Suspense>
            )}
          </div>
          <div hidden={page !== "history"} className="page">
            <History dashboard={dashboard} onOpen={openJob} />
          </div>
          <div hidden={page !== "settings"} className="page">
            <Settings system={system} refresh={refresh} />
          </div>
          {session.account?.role === "admin" && (
            <div hidden={page !== "accounts"} className="page">
              <Accounts
                active={page === "accounts"}
                currentId={session.account.id!}
                onIdentityChange={checkSession}
              />
            </div>
          )}
        </main>
        <footer className="app-footer">
          <span>boykov.services</span>
          <span>Внутренние инструменты команды</span>
          <span>Сделано, чтобы работать проще.</span>
        </footer>
      </div>
      {selectedJob && (
        <dialog
          ref={modalRef}
          className="job-dialog"
          onCancel={() => setSelectedJob(null)}
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              modalRef.current?.close();
              setSelectedJob(null);
            }
          }}
        >
          <div className="dialog-heading">
            <span className="eyebrow">ДОКУМЕНТЫ</span>
            <button
              className="icon-button"
              onClick={() => {
                modalRef.current?.close();
                setSelectedJob(null);
              }}
              aria-label="Закрыть"
            >
              <X size={20} />
            </button>
          </div>
          <h2>{selectedJob.title}</h2>
          <p className="muted">{dateTime(selectedJob.createdAt)} · МСК</p>
          <Status value={selectedJob.status} />
          {selectedJob.createdBy && (
            <p className="small muted">Создано: {selectedJob.createdBy.name}</p>
          )}
          {(jobError || selectedJob.error) && (
            <Notice tone="error">{jobError || selectedJob.error}</Notice>
          )}
          {selectedJob.result?.number && (
            <p>Документ № {selectedJob.result.number}</p>
          )}
          {selectedJob.result?.templateVersion && (
            <p className="small muted">
              Версия шаблона: v{selectedJob.result.templateVersion}
            </p>
          )}
          {selectedJob.result?.draft && (
            <Notice>
              Черновик с пропусками. Проверьте отмеченные поля в файле.
            </Notice>
          )}
          {selectedJob.downloadUrl && (
            <a className="button primary" href={selectedJob.downloadUrl}>
              <ArrowDownToLine size={17} />
              Скачать DOCM
            </a>
          )}
          {["running", "queued"].includes(selectedJob.status) && (
            <button
              className="button secondary"
              onClick={() => openJob(selectedJob)}
            >
              Обновить статус
            </button>
          )}
        </dialog>
      )}
    </div>
  );
}
