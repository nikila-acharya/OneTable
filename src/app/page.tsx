export default function Home() {
  return (
    <main className="ot-home">
      <div className="ot-home-card">
        <div className="logo" aria-hidden="true" />
        <div className="wordmark">OneTable</div>
        <p className="muted">One plan for everyone, from food you already love.</p>
        <p>
          <a className="link" href="/sample">
            See a sample week — no account needed ›
          </a>
        </p>
        <p>
          <a className="link" href="/chat">
            Chat with your household agent ›
          </a>
        </p>
        <p>
          <a className="link" href="/inbox">
            Approvals inbox ›
          </a>
        </p>
        <p>
          <a className="link" href="/plan">
            See this week&apos;s plan ›
          </a>
        </p>
        <p>
          <a className="link" href="/groceries">
            Grocery list for the week ›
          </a>
        </p>
        <p>
          <a className="link" href="/settings">
            Household settings ›
          </a>
        </p>
        <p>
          <a className="link" href="/onboarding">
            Set up your household ›
          </a>
        </p>
      </div>
    </main>
  );
}
