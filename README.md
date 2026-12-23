# Local Agent Factory

**Spin up your own AI software factory in minutes.**

Local Agent Factory turns a single Docker host into a small, organized software team. A manager agent plans the work, specialized AI "employees" execute it, and you stay in control of the decisions that matter.

Every team member gets its own isolated environment, its own persistent memory, and its own role instructions. Give each one exactly the skills and tools it needs — whether that is coding, research, testing with a real browser, or working with Git.

## Why Local Agent Factory?

- **Real separation between team members** — each employee runs in its own container with a private workspace and persistent data, so their work and context never collide.
- **Customizable skills and tools** — each role has its own instructions, model, workspace, and optional tools like Playwright or Git access.
- **One shared source of truth** — `PROJECT.md` gives the whole team the same project rules and context, while `flow.yaml` defines how an idea moves to production.
- **A manager that coordinates, not micromanages** — your Pi manager session delegates work, verifies results, tracks tasks, and escalates decisions back to you.
- **Humans in the loop** — mark steps as human-owned or add approval gates, so the manager never assigns your decisions to an AI employee.
- **Lessons learned** — members can propose reusable lessons. Review them at `/ui/lessons`, choose a severity and approve or reject each one. Approved critical rules apply to the member’s next task. Other approved lessons go into its private Markdown library.
- **Visibility at a glance** — a clean local dashboard shows your workflow and the live health and current tasks of every team member.
- **Ready in minutes** — one install script wires up your members, routing, workspace isolation, and dashboard.
- **A clean project folder** — after install, your project root holds only the manager's `AGENTS.md` (plus a hidden `.factory/` home for all factory files and state), with no factory git repository attached.
- **Yours, locally** — runs on your own machine, with local-only access and an MIT license.

## How it works

1. **Describe the project** — write down the goals, rules, and standards every employee should know.
2. **Plan your team** — choose the roles you need and the tools each one gets.
3. **Install** — the installer builds the images, creates the team members, and starts the local gateway and dashboard.
4. **Run the workflow** — the manager assigns tasks, checks the output, and brings you in at the gates you define.

Your team persists between runs: workspaces, task history, and session records stay intact across restarts and redeploys. Each task runs in a fresh Pi session, so members start clean and rely on files and task messages for handoff.

## Ready to build your factory?

👉 **[Go to the Installation Guide](INSTALLATION.md)**

Looking for the architecture, APIs, scripts, configuration, and internals? See **[Technical Details](TECH_DETAILS.md)**.

## License

MIT — see [LICENSE](LICENSE).
