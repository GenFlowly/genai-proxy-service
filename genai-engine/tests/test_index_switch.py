"""deploy/index_switch.py, which the proxy workflows run around the proxy's deploy: a stage whose set-up is half done
stays as it is and the run says what is missing; a stage that is set up switches over in one deploy, the proxy first;
the two settings that take it back win. flyctl, curl and psql are fakes, and the proxy's deploy is played.

Run with `python -m unittest tests.test_index_switch`."""
import json
import pathlib
import re
import subprocess
import sys
import tempfile
import textwrap
import unittest

import yaml

ROOT = pathlib.Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "genai-engine" / "deploy" / "index_switch.py"
STAGES = {"development": ("dev-proxy-server.yml", "fly.toml"), "production": ("prod-proxy-server.yml", "fly.production.toml")}
PASSWORD, HOST, PROJECT = "not-a%2Dreal-password", "aws-0-us-east-1.pooler.supabase.com", "aprojectref"
ADDRESS = f"postgresql://rag_reader.{PROJECT}:{PASSWORD}@{HOST}:6543/postgres?sslmode=verify-full"
CERTIFICATE = "-----BEGIN CERTIFICATE-----\nZmFrZQ==\n-----END CERTIFICATE-----"
SECRET_PARTS = (PASSWORD, "not-a-real-password", HOST, PROJECT)
ENGINE, PROXY = "genai-retrieval-server-development", "genai-proxy-server-development"

# One program for the three. The world is a JSON file that every call reads and writes.
FAKE = textwrap.dedent("""\
    #!{python}
    import json, os, sys, time
    name, args, path = os.path.basename(sys.argv[0]), sys.argv[1:], {world!r}
    world = json.load(open(path))
    def keep():
        json.dump(world, open(path, "w"))
    if name == "psql":
        world["psql"].append({{"args": args, "env": dict(os.environ)}})
        keep()
        answer = world["database"]
        if answer == "hangs":
            time.sleep(60)
        if answer[:1].isdigit() or answer[:1] == "-":
            print(answer)
            sys.exit(0)
        sys.stderr.write(answer)
        sys.exit(2)
    if name == "curl":
        states = world["health"]
        state = states.pop(0) if len(states) > 1 else states[0]
        keep()
        if state == "down":
            sys.exit(7)
        body = {{"another's": "<html>Sign in</html>", "ill": '{{"status":"starting"}}', "a list": "[]"}}.get(state)
        saves = "x-index-saves: %s\\r\\n" % state if state and not body else ""
        sys.stdout.write("HTTP/2 200\\r\\ncontent-type: application/json\\r\\n" + saves + "\\r\\n" + (body or '{{"status":"healthy"}}'))
        sys.exit(0)
    app = args[args.index("--app") + 1]
    if world["hangs"].get(" ".join(args[:2])):
        world["hangs"][" ".join(args[:2])] -= 1
        keep()
        time.sleep(60)
    if world["fails"].get(" ".join(args[:2])):
        world["fails"][" ".join(args[:2])] -= 1
        keep()
        sys.exit(1)
    if args[:2] == ["secrets", "list"]:
        print(json.dumps([{{world["called"]: secret, "digest": "d", "status": "Deployed"}} for secret in world["secrets"][app]]))
        sys.exit(0)
    if args[:2] == ["machines", "list"] and "proxy" in app:
        print(json.dumps([{{"id": digest, "state": "started", "image_ref": {{"digest": digest}}}} for digest in world["images"]]))
        sys.exit(0)
    if args[:2] == ["machines", "list"]:
        print(json.dumps([{{"id": "m1", "state": "started", "checks": [{{"status": world["checks"]}}]}},
                          {{"id": "m2", "state": "stopped", "checks": []}}]))
        sys.exit(0)
    given = sys.stdin.read()
    world["did"].append([args[0] + " " + args[1], app.split("-")[1], given.strip() or " ".join(a for a in args[2:] if a.isupper())])
    if args[:2] == ["secrets", "import"]:
        world["secrets"][app].append(given.partition("=")[0])
    if args[:2] == ["secrets", "unset"]:
        world["secrets"][app].remove(args[-1])
    keep()
    """)


class _Deploy(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = pathlib.Path(folder.name)
        (self.folder / "bin").mkdir()
        self.world_file = self.folder / "world.json"
        for name in ("flyctl", "curl", "psql"):
            fake = self.folder / "bin" / name
            fake.write_text(FAKE.format(python=sys.executable, world=str(self.world_file)))
            fake.chmod(0o755)
        self.world(database="60 90 0", health=[""], checks="passing", fails={}, hangs={}, called="name", images=["new", "new"], secrets={ENGINE: ["DATABASE_URL"], PROXY: ["KMS_KEY_ID"]}, did=[], psql=[])
        self.configure()

    def world(self, **changes) -> dict:
        world = {**(json.loads(self.world_file.read_text()) if self.world_file.exists() else {}), **changes}
        self.world_file.write_text(json.dumps(world))
        return world

    def configure(self, saves="on", uses="search,tool,recall"):
        (self.folder / "proxy.toml").write_text(f'app = "p"\n[env]\n  INDEX_SAVES = "{saves}"\n')
        (self.folder / "engine.toml").write_text(f'app = "e"\n[env]\n  RAG_SEARCH_USES = "{uses}"\n')

    def run_step(self, step, *, fails=False, **environment) -> str:
        output, summary = self.folder / "output", self.folder / "summary"
        output.write_text("")
        env = {"PATH": f"{self.folder / 'bin'}:/usr/bin:/bin", "STAGE": "development", "PROXY_CONFIG": str(self.folder / "proxy.toml"),
               "ENGINE_CONFIG": str(self.folder / "engine.toml"), "GITHUB_OUTPUT": str(output), "GITHUB_STEP_SUMMARY": str(summary),
               "WAIT_SECONDS": "0", "WAIT_ATTEMPTS": "12", **environment}
        done = subprocess.run([sys.executable, str(SCRIPT), step], env=env, capture_output=True, text=True, timeout=120)
        said = done.stdout + done.stderr
        self.assertEqual(done.returncode, 1 if fails else 0, said)
        for part in SECRET_PARTS:
            self.assertNotIn(part, said + (summary.read_text() if summary.exists() else ""))
        if step == "before":
            self.feeds = output.read_text().strip().partition("feeds=")[2]
        return said

    def before(self, dsn=ADDRESS, certificate=CERTIFICATE, **how) -> str:
        return self.run_step("before", RAG_POSTGRES_DSN=dsn, RAG_POSTGRES_SSL_ROOT_CERT=certificate, **how)

    def after(self, outcome="success", **how) -> str:
        return self.run_step("after", FEEDS=self.feeds, PROXY_DEPLOYED=outcome, **how)

    def did(self) -> list:
        """What was changed since the last call, in order."""
        done = self.world()["did"]
        self.world(did=[])
        return done

    def switched_on(self):
        self.before()
        self.world(health=["on"])
        self.after()
        self.assertIn("RAG_INDEX_FED", self.world()["secrets"][ENGINE])
        self.did()


FED_ON = [["secrets import", "retrieval", "RAG_INDEX_FED=on"], ["secrets deploy", "retrieval", ""], ["machine start", "retrieval", ""]]
FED_OFF = [["secrets import", "retrieval", "RAG_INDEX_BEHIND=on"], ["secrets unset", "retrieval", "RAG_INDEX_FED"], ["secrets deploy", "retrieval", ""], ["machine start", "retrieval", ""]]


class HalfDoneTest(_Deploy):
    def stays_off(self, said, step):
        self.assertIn("stays off, and everything is as before it. Missing: " + step, said)
        self.assertNotIn("::error::", said)
        self.assertEqual(self.feeds, "")
        self.after()
        self.assertEqual(self.did(), [])

    def test_without_both_secrets_nothing_is_asked_and_nothing_changes(self):
        for given, lacking in (({"dsn": ""}, "no RAG_POSTGRES_DSN"), ({"certificate": " "}, "no RAG_POSTGRES_SSL_ROOT_CERT"),
                               ({"dsn": "", "certificate": ""}, "no RAG_POSTGRES_DSN and no RAG_POSTGRES_SSL_ROOT_CERT")):
            with self.subTest(lacking):
                self.stays_off(self.before(**given), f"step 8: the development environment has {lacking}")
        self.assertEqual(self.world()["psql"], [])

    def test_an_address_the_engine_would_refuse_is_not_asked(self):
        for dsn in ("https://example.com", "nonsense", ADDRESS.replace(":6543", ":5432"), ADDRESS.replace(":6543", ":port"),
                    ADDRESS.replace("verify-full", "require"), ADDRESS.partition("?")[0], ADDRESS.replace("rag_reader", "rag_writer"),
                    ADDRESS.replace(f":{PASSWORD}", ""), ADDRESS.replace(HOST, "[broken")):
            with self.subTest(dsn=re.sub(PASSWORD, "", dsn)):
                self.stays_off(self.before(dsn), "step 8: RAG_POSTGRES_DSN")
        self.stays_off(self.before(certificate="a path"), "step 8: RAG_POSTGRES_SSL_ROOT_CERT")
        self.assertEqual(self.world()["psql"], [])

    def test_what_the_database_says_names_the_step_and_none_of_it_is_shown(self):
        at = f'psql: error: connection to server at "{HOST}" (3.4.5.6), port 6543 failed: '
        for database, step in (
                (at + f'FATAL:  password authentication failed for user "rag_reader.{PROJECT}" {PASSWORD}\n', "step 3 or 8"),
                (at + "FATAL:  Tenant or user not found\n", "step 3 or 8"),
                (at + "SSL error: certificate verify failed\n", "step 4 or 8"),
                (at + "timeout expired\n", "step 8: the database"),
                (f'psql: error: could not translate host name "{HOST}" to address: Name or service not known\n', "step 8: the database"),
                ("ERROR:  42P01\n", "step 6: the tables"), ("ERROR:  3F000\n", "step 6: the tables"), ("ERROR:  42501\n", "step 6: the tables"),
                ("-1 -1 0", "step 6: no worker of the index has signed in"), ("60 -1 0", "step 6: the workers have signed in, and the Lambda that takes"),
                (f"{3 * 3600} 60 0", "step 6: the index's workers have not signed in"), (f"60 {3 * 3600} 0", "step 6: the Lambda that takes the events has not"),
                ("60 90 1", "step 5 or 8: the Lambdas of another stage"), ("-1 -1 2", "step 5 or 8: the Lambdas of another stage"),
                ("1 2", "step 6: the database's answer could not be read")):
            with self.subTest(database=str(database).replace(HOST, "")):
                self.world(database=database)
                self.stays_off(self.before(), step)

    def test_the_database_is_asked_over_a_verified_connection_and_its_address_is_on_no_command_line(self):
        self.before()
        asked = self.world()["psql"][0]
        self.assertFalse([part for part in SECRET_PARTS if part in " ".join(asked["args"])])
        self.assertEqual({name: asked["env"].get(name) for name in ("PGSSLMODE", "PGCONNECT_TIMEOUT", "PGHOST", "PGPORT", "PGUSER", "PGPASSWORD", "PGDATABASE")},
                         {"PGSSLMODE": "verify-full", "PGCONNECT_TIMEOUT": "10", "PGHOST": HOST, "PGPORT": "6543",
                          "PGUSER": f"rag_reader.{PROJECT}", "PGPASSWORD": "not-a-real-password", "PGDATABASE": "postgres"})
        self.assertNotIn("RAG_POSTGRES_DSN", asked["env"])
        self.assertFalse(pathlib.Path(asked["env"]["PGSSLROOTCERT"]).exists())

    def test_either_brake_keeps_a_stage_that_is_set_up_from_switching(self):
        for how, reason in (({"saves": "off"}, "INDEX_SAVES"), ({"uses": ""}, "RAG_SEARCH_USES")):
            with self.subTest(reason):
                self.configure(**how)
                self.stays_off(self.before(), reason)


class SwitchTest(_Deploy):
    def test_a_stage_that_is_set_up_switches_over_in_one_deploy_the_proxy_first(self):
        self.assertIn("this deploy switches it on", self.before())
        self.assertEqual((self.feeds, self.did()), ("on", [["secrets import", "proxy", "INDEX_SET_UP=done"]]))
        # The old release answers until the new one has taken over.
        self.world(health=["", "down", "on", "on", "", "on"])
        self.assertIn("the engine answers from it (search,tool,recall)", self.after())
        self.assertEqual(self.did(), FED_ON)

    def test_the_next_deploys_change_nothing_and_do_not_ask_the_database(self):
        self.switched_on()
        self.world(database="hangs", psql=[])
        self.before(dsn="", certificate="")
        self.after()
        self.assertEqual((self.feeds, self.did(), self.world()["psql"]), ("on", [], []))

    def test_the_engine_stays_as_it_is_while_the_live_proxy_does_not_feed_the_index(self):
        self.before()
        self.did()
        self.assertIn("::warning::The live proxy does not feed", self.after())
        self.after("failure")
        self.assertEqual(self.did(), [])
        self.world(health=["down"])
        self.assertIn("::error::The live proxy does not answer", self.after(fails=True))
        self.assertEqual(self.did(), [])

    def test_one_machine_of_another_release_keeps_the_engine_from_switching(self):
        self.before()
        self.did()
        self.world(health=["on"], images=["new", "old"])
        self.assertIn("or not every machine of it", self.after())
        self.assertEqual(self.did(), [])

    def test_an_engine_that_is_fed_stays_on_until_a_machine_says_that_the_index_is_not(self):
        self.switched_on()
        self.before()
        self.world(images=["new", "old"])
        self.assertIn("goes on answering from it", self.after())
        self.world(images=["new", "new"], health=["on", "down"] * 12)
        self.assertIn("goes on answering from it", self.after())
        self.assertEqual(self.did(), [])
        for answer in ("", "off"):
            with self.subTest(answer=answer):
                self.world(health=["on", "down", "on", answer, "on"], secrets={ENGINE: ["RAG_INDEX_FED"], PROXY: ["INDEX_SET_UP"]})
                self.assertIn("the engine answers as before it", self.after())
                self.assertEqual(self.did(), FED_OFF)

    def test_machines_without_an_image_are_an_error_that_says_so(self):
        self.before()
        self.did()
        self.world(health=["on"], images=["new", None])
        self.assertIn("::error::flyctl machines list names no image_ref.digest", self.after(fails=True))
        self.assertEqual(self.did(), [])

    def test_a_failed_deploy_never_switches_the_engine_on_and_may_take_it_back(self):
        self.before()
        self.did()
        self.world(health=["on"])
        for outcome in ("failure", "cancelled", "skipped", ""):
            self.assertIn("did not succeed", self.after(outcome))
        self.assertEqual(self.did(), [])
        self.after()
        self.assertEqual(self.did(), FED_ON)
        self.after("failure")
        self.assertEqual(self.did(), [])
        self.world(health=[""])
        self.assertIn("Cause: the live proxy answered without X-Index-Saves", self.after("failure"))
        self.assertEqual(self.did(), FED_OFF)

    def test_fly_that_does_not_answer_fails_no_deploy_of_a_stage_without_an_index(self):
        for call, times in (("secrets list", 2), ("secrets list", 30), ("secrets import", 30)):
            with self.subTest(call, times=times):
                self.world(fails={call: times}, health=[""], secrets={ENGINE: [], PROXY: []}, database="60 90 0")
                self.before()
                self.assertEqual(self.feeds, "" if call == "secrets import" else "on")
                if not self.feeds:
                    self.after()
                    self.assertEqual(self.did(), [])
                self.world(did=[])
        # Neither Fly nor the proxy says anything.
        self.world(fails={"secrets list": 30}, health=["down"])
        self.assertIn("this deploy leaves it as it is", self.before())
        self.assertEqual((self.feeds, self.did()), ("", []))
        self.configure(saves="off")
        self.world(fails={"secrets list": 30})
        self.before(fails=True)

    def test_a_call_that_hangs_ends_and_keeps_no_proxy_from_its_deploy_on_a_stage_without_an_index(self):
        for call, feeds in (("secrets list", "on"), ("secrets import", "")):
            with self.subTest(call):
                self.world(hangs={call: 30}, secrets={ENGINE: [], PROXY: []}, did=[])
                self.assertIn("did not end in time", self.before(FLY_SECONDS="1"))
                self.assertEqual(self.feeds, feeds)
        self.world(hangs={"secrets list": 30}, did=[])
        self.before(dsn="", FLY_SECONDS="1")
        self.assertEqual((self.feeds, self.did()), ("", []))
        self.world(health=["on"])
        self.assertIn("::error::flyctl secrets list did not end in time", self.before(fails=True, FLY_SECONDS="1"))

    def test_only_a_list_is_asked_again_after_it_hung(self):
        self.switched_on()
        self.world(hangs={"secrets list": 1})
        self.before(dsn="", FLY_SECONDS="1")
        self.assertEqual((self.feeds, self.did(), self.world()["hangs"]), ("on", [], {"secrets list": 0}))
        self.world(hangs={"machines list": 1})
        self.after(FLY_SECONDS="1")
        self.assertEqual((self.did(), self.world()["hangs"]), ([], {"machines list": 0}))
        self.configure(saves="off")
        self.world(hangs={"secrets unset": 1})
        self.assertIn("flyctl secrets unset did not end in time", self.before(dsn="", fails=True, FLY_SECONDS="1"))

    def test_the_steps_time_ends_a_call_with_an_error(self):
        self.switched_on()
        self.configure(saves="off")
        self.world(hangs={"secrets deploy": 1})
        self.assertIn("::error::flyctl secrets deploy did not end in time", self.before(dsn="", fails=True, STEP_SECONDS="10"))

    def test_a_200_that_is_not_the_proxys_own_says_nothing(self):
        self.switched_on()
        for answer in ("another's", "ill", "a list"):
            with self.subTest(answer=answer):
                self.world(health=[answer])
                self.assertIn("::warning::The live proxy of development did not answer /health", self.before(dsn=""))
                self.assertIn("::error::The live proxy does not answer", self.after(fails=True))
                self.after("failure")
                self.assertEqual((self.feeds, self.did()), ("on", []))

    def test_a_release_from_before_the_index_put_back_by_hand_leaves_the_note(self):
        for answer, cause in (("", "Cause: the live proxy answered without X-Index-Saves"), ("off", "Cause: the live proxy answered X-Index-Saves: off")):
            with self.subTest(answer=answer):
                self.world(secrets={ENGINE: ["RAG_INDEX_FED"], PROXY: ["INDEX_SET_UP"]}, health=["down", "on", answer, "on"])
                said = self.before(dsn="")
                self.assertIn("has missed what was saved", said)
                self.assertIn(cause, said)
                self.assertEqual((self.feeds, self.did()), ("on", FED_OFF))
                self.assertIn("RAG_INDEX_BEHIND is removed", self.after())
                self.assertEqual(self.did(), [])
        for health, warned in ((["down"], True), (["on", "down"] * 6, False)):
            with self.subTest(health=health[:2]):
                self.world(secrets={ENGINE: ["RAG_INDEX_FED"], PROXY: ["INDEX_SET_UP"]}, health=health)
                self.assertEqual("did not answer /health" in self.before(dsn=""), warned)
                self.assertEqual((self.feeds, self.did()), ("on", []))

    def test_an_engine_that_kept_the_index_beside_the_note_loses_it_at_the_next_deploy(self):
        self.switched_on()
        self.configure(saves="off")
        self.world(fails={"secrets unset": 3})
        self.before(dsn="", fails=True)
        self.assertEqual(self.did(), FED_OFF[:1])
        self.configure()
        self.assertIn("Cause: RAG_INDEX_BEHIND was already there", self.before(dsn=""))
        self.assertEqual((self.feeds, self.did()), ("on", FED_OFF[1:]))

    def test_a_list_in_another_form_never_hides_that_the_engine_is_fed(self):
        self.switched_on()
        self.configure(saves="off")
        self.world(called="Name")
        self.assertIn("in a form this script does not know", self.before(fails=True))
        self.assertEqual(self.did(), [])

    def test_saves_off_takes_the_engine_back_before_the_proxy_and_on_alone_does_not_bring_it_again(self):
        self.switched_on()
        self.configure(saves="off")
        self.before(dsn="")
        self.assertEqual((self.feeds, self.did()), ("off", FED_OFF))
        self.before(dsn="")
        self.assertEqual((self.feeds, self.did()), ("off", []))
        self.world(health=["on", "off"])
        self.assertIn("is off", self.after())
        self.assertEqual(self.did(), [])
        self.configure()
        self.before(dsn="")
        self.assertEqual((self.feeds, self.did()), ("on", []))
        # The index has not heard of what was saved in between, until a person says that it has.
        self.world(health=["on"])
        self.assertIn("RAG_INDEX_BEHIND is removed", self.after())
        self.assertEqual(self.did(), [])
        self.world(secrets={**self.world()["secrets"], ENGINE: ["DATABASE_URL"]})
        self.before(dsn="")
        self.after()
        self.assertEqual(self.did(), FED_ON)

    def test_without_the_engines_uses_the_proxy_goes_on_feeding(self):
        self.switched_on()
        self.configure(uses="")
        self.before(dsn="")
        self.assertIn("as before it, because RAG_SEARCH_USES is empty", self.after())
        self.assertEqual((self.feeds, self.did()), ("on", []))

    def test_a_stage_whose_proxy_is_no_longer_set_up_takes_the_engine_back(self):
        self.switched_on()
        self.world(secrets={ENGINE: ["RAG_INDEX_FED"], PROXY: []})
        self.before(dsn="")
        self.assertEqual((self.feeds, self.did()), ("", FED_OFF))

    def test_an_engine_that_is_not_healthy_after_it_fails_the_job(self):
        self.before()
        self.world(health=["on"], checks="critical")
        self.assertIn("did not reach passing health checks", self.after(fails=True))


class StagesFilesTest(_Deploy):
    def test_neither_brake_is_on_in_the_stages_own_files(self):
        """A stage whose set-up is done lacks nothing else."""
        for stage, (_, config) in STAGES.items():
            with self.subTest(stage):
                self.world(secrets={f"genai-proxy-server-{stage}": [], f"genai-retrieval-server-{stage}": []}, psql=[])
                said = self.before(STAGE=stage, PROXY_CONFIG=str(ROOT / "genai-proxy-server" / config),
                                   ENGINE_CONFIG=str(ROOT / "genai-engine" / config))
                self.assertIn(f"The set-up of the unified index of {stage} is done", said)
                self.assertIn(f"stage = '{stage}'", " ".join(self.world()["psql"][0]["args"]))


class WorkflowsTest(unittest.TestCase):
    def test_both_deploys_run_it_around_the_proxys_deploy(self):
        for stage, (workflow, config) in STAGES.items():
            with self.subTest(stage):
                jobs = yaml.safe_load((ROOT / ".github" / "workflows" / workflow).read_text())
                steps = jobs["jobs"]["deploy"]["steps"]
                self.assertEqual(jobs["env"]["STAGE"], stage)
                runs = [index for index, step in enumerate(steps) if "index_switch.py" in (step.get("run") or "")]
                proxy = next(index for index, step in enumerate(steps) if step.get("id") == "deploy_proxy")
                engine = next(index for index, step in enumerate(steps) if step.get("name") == "Deploy Retrieval Server to Fly.io")
                before, after = (steps[index] for index in runs)
                self.assertTrue(engine < runs[0] < proxy < runs[1])
                self.assertEqual([step["run"] for step in (before, after)],
                                 [f"python3 genai-engine/deploy/index_switch.py {name}" for name in ("before", "after")])
                for step in (before, after):
                    self.assertEqual(step["timeout-minutes"], 15)
                    self.assertEqual(step["env"]["PROXY_CONFIG"], f"genai-proxy-server/{config}")
                    self.assertEqual(step["env"]["ENGINE_CONFIG"], f"genai-engine/{config}")
                self.assertEqual(after["if"], "${{ always() && steps.index.outcome == 'success' }}")
                self.assertEqual((before["id"], after["env"]["FEEDS"], after["env"]["PROXY_DEPLOYED"]),
                                 ("index", "${{ steps.index.outputs.feeds }}", "${{ steps.deploy_proxy.outcome }}"))
                # A database that is away, or a set-up that is half done, is no failure of the deploy.
                self.assertNotIn("continue-on-error", before)


if __name__ == "__main__":
    unittest.main()
