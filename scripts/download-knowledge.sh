#!/bin/bash
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
ZIM_DIR="$PROJECT_DIR/zim"
mkdir -p "$ZIM_DIR"

# Shared progress + error log helpers. Writes data/downloads/state.json so
# the library page can show live progress even across navigations, and
# data/downloads/errors.jsonl so bad catalog URLs are queryable.
# shellcheck source=lib/download-log.sh
source "$SCRIPT_DIR/lib/download-log.sh"
# shellcheck source=lib/kiwix-resolve.sh
source "$SCRIPT_DIR/lib/kiwix-resolve.sh"
export KRULL_DOWNLOAD_KIND=knowledge

echo "Knowledge Base Downloader for Krull AI"
echo ""

# --- Catalog ---
# Each entry: KEY|FILE|DESCRIPTION|SIZE
CATALOG=(
    # Developer Documentation (DevDocs)
    "devdocs-python|devdocs/devdocs_en_python_2026-10.zim|Python standard library docs|4.6 MB"
    "devdocs-javascript|devdocs/devdocs_en_javascript_2026-10.zim|JavaScript reference|2.5 MB"
    "devdocs-typescript|devdocs/devdocs_en_typescript_2026-10.zim|TypeScript reference|0.9 MB"
    "devdocs-node|devdocs/devdocs_en_node_2026-08.zim|Node.js docs|1.4 MB"
    "devdocs-react|devdocs/devdocs_en_react_2026-11.zim|React docs|2.6 MB"
    "devdocs-docker|devdocs/devdocs_en_docker_2026-10.zim|Docker documentation|1.7 MB"
    "devdocs-kubernetes|devdocs/devdocs_en_kubernetes_2026-10.zim|Kubernetes docs|0.5 MB"
    "devdocs-git|devdocs/devdocs_en_git_2026-10.zim|Git reference|1.5 MB"
    "devdocs-rust|devdocs/devdocs_en_rust_2026-10.zim|Rust documentation|5.9 MB"
    "devdocs-go|devdocs/devdocs_en_go_2026-10.zim|Go documentation|1.6 MB"
    "devdocs-bash|devdocs/devdocs_en_bash_2026-10.zim|Bash reference|0.5 MB"
    "devdocs-css|devdocs/devdocs_en_css_2026-10.zim|CSS reference|2.6 MB"
    "devdocs-html|devdocs/devdocs_en_html_2026-10.zim|HTML reference|1.6 MB"
    "devdocs-svg|devdocs/devdocs_en_svg_2026-10.zim|SVG reference|0.8 MB"
    "devdocs-nextjs|devdocs/devdocs_en_nextjs_2026-10.zim|Next.js framework docs|1 MB"
    "devdocs-tailwindcss|devdocs/devdocs_en_tailwindcss_2026-11.zim|Tailwind CSS docs|0.5 MB"
    "devdocs-fastapi|devdocs/devdocs_en_fastapi_2026-10.zim|FastAPI framework docs|2.4 MB"
    "devdocs-vite|devdocs/devdocs_en_vite_2026-10.zim|Vite build tool docs|0.5 MB"
    "devdocs-nginx|devdocs/devdocs_en_nginx_2026-10.zim|Nginx web server docs|0.8 MB"
    "devdocs-php|devdocs/devdocs_en_php_2026-11.zim|PHP documentation|7.2 MB"
    "devdocs-phpunit|devdocs/devdocs_en_phpunit_2026-10.zim|PHPUnit testing framework|0.4 MB"
    "devdocs-mariadb|devdocs/devdocs_en_mariadb_2026-10.zim|MariaDB/MySQL docs|9.3 MB"
    "devdocs-postgresql|devdocs/devdocs_en_postgresql_2026-10.zim|PostgreSQL docs|2.5 MB"
    "devdocs-sqlite|devdocs/devdocs_en_sqlite_2026-10.zim|SQLite docs|3.3 MB"
    "devdocs-redis|devdocs/devdocs_en_redis_2026-10.zim|Redis docs|0.8 MB"
    "devdocs-numpy|devdocs/devdocs_en_numpy_2026-10.zim|NumPy docs|5 MB"
    "devdocs-pandas|devdocs/devdocs_en_pandas_2026-10.zim|Pandas docs|4.7 MB"
    "devdocs-scikit|devdocs/devdocs_en_scikit-learn_2026-10.zim|Scikit-learn docs|56 MB"

    # Programming Languages (DevDocs)
    "devdocs-c|devdocs/devdocs_en_c_2026-10.zim|C language and standard library reference|1.3 MB"
    "devdocs-cpp|devdocs/devdocs_en_cpp_2026-10.zim|C++ language and standard library reference|7.7 MB"
    "devdocs-java|devdocs/devdocs_en_openjdk_2026-08.zim|Java (OpenJDK) standard library API|14 MB"
    "devdocs-kotlin|devdocs/devdocs_en_kotlin_2026-10.zim|Kotlin language and standard library|7.8 MB"
    "devdocs-dart|devdocs/devdocs_en_dart_2026-10.zim|Dart language and core libraries|9.6 MB"
    "devdocs-ruby|devdocs/devdocs_en_ruby_2026-10.zim|Ruby core and standard library|2 MB"
    "devdocs-haskell|devdocs/devdocs_en_haskell_2026-10.zim|Haskell language and base libraries|3.9 MB"
    "devdocs-lua|devdocs/devdocs_en_lua_2026-11.zim|Lua reference manual|0.4 MB"
    "devdocs-perl|devdocs/devdocs_en_perl_2026-10.zim|Perl language and core modules|5.1 MB"
    "devdocs-r|devdocs/devdocs_en_r_2026-10.zim|R language and base packages|4.7 MB"
    "devdocs-julia|devdocs/devdocs_en_julia_2026-11.zim|Julia language and standard library|1.6 MB"
    "devdocs-scala|devdocs/devdocs_en_scala_2026-10.zim|Scala language and standard library|1.8 MB"
    "devdocs-elixir|devdocs/devdocs_en_elixir_2026-10.zim|Elixir language and standard library|1.3 MB"
    "devdocs-erlang|devdocs/devdocs_en_erlang_2026-11.zim|Erlang/OTP reference|3.7 MB"
    "devdocs-zig|devdocs/devdocs_en_zig_2026-11.zim|Zig language reference and standard library|0.4 MB"
    "devdocs-clojure|devdocs/devdocs_en_clojure_2026-08.zim|Clojure core library|0.4 MB"
    "devdocs-crystal|devdocs/devdocs_en_crystal_2026-10.zim|Crystal language and standard library|2.3 MB"
    "devdocs-d|devdocs/devdocs_en_d_2026-10.zim|D language and Phobos library|1.7 MB"
    "devdocs-nim|devdocs/devdocs_en_nim_2026-10.zim|Nim language and standard library|2 MB"
    "devdocs-ocaml|devdocs/devdocs_en_ocaml_2026-05.zim|OCaml language and standard library|1.7 MB"
    "devdocs-odin|devdocs/devdocs_en_odin_2026-10.zim|Odin language and core library|6.2 MB"
    "devdocs-groovy|devdocs/devdocs_en_groovy_2026-10.zim|Groovy language and GDK|3.2 MB"
    "devdocs-fortran|devdocs/devdocs_en_gnu-fortran_2026-10.zim|GNU Fortran reference|0.7 MB"
    "devdocs-cobol|devdocs/devdocs_en_gnu-cobol_2026-10.zim|GnuCOBOL reference|0.5 MB"
    "devdocs-elisp|devdocs/devdocs_en_elisp_2026-10.zim|Emacs Lisp reference|2.2 MB"
    "devdocs-powershell|devdocs/devdocs_en_powershell_2026-10.zim|PowerShell reference|1.9 MB"
    "devdocs-tcl-tk|devdocs/devdocs_en_tcl-tk_2026-10.zim|Tcl/Tk reference|1.3 MB"
    "devdocs-gcc|devdocs/devdocs_en_gcc_2026-10.zim|GCC compiler manual|1.6 MB"
    "devdocs-cmake|devdocs/devdocs_en_cmake_2026-10.zim|CMake build system reference|2.8 MB"
    "devdocs-make|devdocs/devdocs_en_gnu-make_2026-10.zim|GNU Make manual|0.5 MB"

    # AI, Machine Learning & Data (DevDocs)
    "devdocs-pytorch|devdocs/devdocs_en_pytorch_2026-10.zim|PyTorch deep learning framework API|6.1 MB"
    "devdocs-tensorflow|devdocs/devdocs_en_tensorflow_2026-08.zim|TensorFlow Python API|6 MB"
    "devdocs-tensorflow-cpp|devdocs/devdocs_en_tensorflow-cpp_2026-10.zim|TensorFlow C++ API|1.4 MB"
    "devdocs-matplotlib|devdocs/devdocs_en_matplotlib_2026-10.zim|Matplotlib plotting library|32 MB"
    "devdocs-statsmodels|devdocs/devdocs_en_statsmodels_2026-11.zim|statsmodels statistical modelling|8 MB"
    "devdocs-scikit-image|devdocs/devdocs_en_scikit-image_2026-10.zim|scikit-image image processing|11 MB"
    "devdocs-polars|devdocs/devdocs_en_polars_2026-10.zim|Polars DataFrame library|1.3 MB"
    "devdocs-duckdb|devdocs/devdocs_en_duckdb_2026-10.zim|DuckDB analytical database|1.9 MB"

    # Infrastructure & DevOps (DevDocs)
    "devdocs-kubectl|devdocs/devdocs_en_kubectl_2026-10.zim|kubectl command reference|0.3 MB"
    "devdocs-terraform|devdocs/devdocs_en_terraform_2026-10.zim|Terraform infrastructure as code|30 MB"
    "devdocs-opentofu|devdocs/devdocs_en_opentofu_2026-10.zim|OpenTofu infrastructure as code|1 MB"
    "devdocs-ansible|devdocs/devdocs_en_ansible_2026-10.zim|Ansible automation|27 MB"
    "devdocs-saltstack|devdocs/devdocs_en_saltstack_2026-10.zim|Salt configuration management|2.9 MB"
    "devdocs-chef|devdocs/devdocs_en_chef_2026-10.zim|Chef configuration management|13 MB"
    "devdocs-vagrant|devdocs/devdocs_en_vagrant_2026-10.zim|Vagrant development environments|0.5 MB"
    "devdocs-haproxy|devdocs/devdocs_en_haproxy_2026-10.zim|HAProxy load balancer|0.8 MB"
    "devdocs-varnish|devdocs/devdocs_en_varnish_2026-10.zim|Varnish HTTP cache|0.6 MB"
    "devdocs-rabbitmq|devdocs/devdocs_en_rabbitmq_2026-10.zim|RabbitMQ message broker|2.2 MB"
    "devdocs-apache-http-server|devdocs/devdocs_en_apache-http-server_2026-10.zim|Apache HTTP Server|1.3 MB"
    "devdocs-homebrew|devdocs/devdocs_en_homebrew_2026-10.zim|Homebrew package manager|3.8 MB"

    # Open-Source Frameworks & Tools (DevDocs)
    "devdocs-django|devdocs/devdocs_en_django_2026-10.zim|Django web framework|2.1 MB"
    "devdocs-django-rest-framework|devdocs/devdocs_en_django-rest-framework_2026-10.zim|Django REST framework|0.5 MB"
    "devdocs-flask|devdocs/devdocs_en_flask_2026-10.zim|Flask web framework|0.5 MB"
    "devdocs-celery|devdocs/devdocs_en_celery_2026-10.zim|Celery task queue|0.8 MB"
    "devdocs-requests|devdocs/devdocs_en_requests_2026-10.zim|Python Requests HTTP library|0.3 MB"
    "devdocs-pytest|devdocs/devdocs_en_pytest_2026-10.zim|pytest testing framework|0.6 MB"
    "devdocs-rails|devdocs/devdocs_en_rails_2026-10.zim|Ruby on Rails|2.8 MB"
    "devdocs-laravel|devdocs/devdocs_en_laravel_2026-10.zim|Laravel PHP framework|3.7 MB"
    "devdocs-symfony|devdocs/devdocs_en_symfony_2026-10.zim|Symfony PHP framework|2.9 MB"
    "devdocs-spring-boot|devdocs/devdocs_en_spring-boot_2026-10.zim|Spring Boot|0.7 MB"
    "devdocs-phoenix|devdocs/devdocs_en_phoenix_2026-10.zim|Phoenix (Elixir) web framework|1.1 MB"
    "devdocs-express|devdocs/devdocs_en_express_2026-11.zim|Express (Node.js) web framework|0.4 MB"
    "devdocs-koa|devdocs/devdocs_en_koa_2026-10.zim|Koa (Node.js) web framework|0.4 MB"
    "devdocs-deno|devdocs/devdocs_en_deno_2026-11.zim|Deno runtime|2.4 MB"
    "devdocs-bun|devdocs/devdocs_en_bun_2026-10.zim|Bun runtime|1.1 MB"
    "devdocs-npm|devdocs/devdocs_en_npm_2026-11.zim|npm package manager|0.6 MB"
    "devdocs-yarn|devdocs/devdocs_en_yarn_2026-10.zim|Yarn package manager|0.5 MB"
    "devdocs-vue|devdocs/devdocs_en_vue_2026-11.zim|Vue.js framework|0.9 MB"
    "devdocs-angular|devdocs/devdocs_en_angular_2026-08.zim|Angular framework|2 MB"
    "devdocs-svelte|devdocs/devdocs_en_svelte_2026-10.zim|Svelte framework|0.5 MB"
    "devdocs-astro|devdocs/devdocs_en_astro_2026-10.zim|Astro web framework|2.2 MB"
    "devdocs-htmx|devdocs/devdocs_en_htmx_2026-10.zim|htmx|0.5 MB"
    "devdocs-electron|devdocs/devdocs_en_electron_2026-10.zim|Electron desktop apps|1.6 MB"
    "devdocs-react-native|devdocs/devdocs_en_react-native_2026-10.zim|React Native|2 MB"
    "devdocs-webpack|devdocs/devdocs_en_webpack_2026-11.zim|webpack bundler|0.7 MB"
    "devdocs-esbuild|devdocs/devdocs_en_esbuild_2026-10.zim|esbuild bundler|0.4 MB"
    "devdocs-babel|devdocs/devdocs_en_babel_2026-10.zim|Babel compiler|0.5 MB"
    "devdocs-eslint|devdocs/devdocs_en_eslint_2026-10.zim|ESLint linter|1 MB"
    "devdocs-prettier|devdocs/devdocs_en_prettier_2026-10.zim|Prettier formatter|0.4 MB"
    "devdocs-jest|devdocs/devdocs_en_jest_2026-10.zim|Jest testing|0.5 MB"
    "devdocs-vitest|devdocs/devdocs_en_vitest_2026-10.zim|Vitest testing|0.8 MB"
    "devdocs-playwright|devdocs/devdocs_en_playwright_2026-10.zim|Playwright browser automation|0.8 MB"
    "devdocs-cypress|devdocs/devdocs_en_cypress_2026-10.zim|Cypress testing|3.9 MB"
    "devdocs-puppeteer|devdocs/devdocs_en_puppeteer_2026-10.zim|Puppeteer browser automation|0.3 MB"
    "devdocs-dom|devdocs/devdocs_en_dom_2026-11.zim|Web DOM APIs|11 MB"
    "devdocs-http|devdocs/devdocs_en_http_2026-10.zim|HTTP reference|1.9 MB"
    "devdocs-jq|devdocs/devdocs_en_jq_2026-10.zim|jq JSON processor|0.3 MB"
    "devdocs-man|devdocs/devdocs_en_man_2026-10.zim|Linux man pages|28 MB"
    "devdocs-bazel|devdocs/devdocs_en_bazel_2026-10.zim|Bazel build system|0.4 MB"
    "devdocs-couchdb|devdocs/devdocs_en_couchdb_2026-10.zim|CouchDB database|0.6 MB"
    "devdocs-influxdata|devdocs/devdocs_en_influxdata_2026-10.zim|InfluxData time-series stack|1.8 MB"
    "devdocs-fish|devdocs/devdocs_en_fish_2026-10.zim|fish shell|0.5 MB"
    "devdocs-zsh|devdocs/devdocs_en_zsh_2026-10.zim|Zsh shell|0.7 MB"
    "devdocs-nushell|devdocs/devdocs_en_nushell_2026-11.zim|Nushell|0.8 MB"
    "devdocs-i3|devdocs/devdocs_en_i3_2026-11.zim|i3 window manager|0.4 MB"
    "devdocs-qt|devdocs/devdocs_en_qt_2026-10.zim|Qt application framework|48 MB"

    # Stack Exchange
    "stackexchange-unix|stack_exchange/unix.stackexchange.com_en_all_2026-10.zim|Unix & Linux Q&A|1.2 GB"
    "stackexchange-ubuntu|stack_exchange/askubuntu.com_en_all_2026-10.zim|Ask Ubuntu Q&A|2.6 GB"
    "stackexchange-codereview|stack_exchange/codereview.stackexchange.com_en_all_2026-10.zim|Code Review Q&A|528 MB"
    "stackexchange-security|stack_exchange/security.stackexchange.com_en_all_2026-10.zim|Information Security Q&A|419 MB"
    "stackexchange-serverfault|stack_exchange/serverfault.com_en_all_2026-10.zim|Server administration Q&A|1.5 GB"
    "stackexchange-superuser|stack_exchange/superuser.com_en_all_2026-10.zim|Computer hardware & software Q&A|3.7 GB"
    "stackexchange-softeng|stack_exchange/softwareengineering.stackexchange.com_en_all_2026-10.zim|Software engineering Q&A|458 MB"
    "stackoverflow|stack_exchange/stackoverflow.com_en_all_2026-07.zim|Full Stack Overflow archive|107 GB"
    "stackexchange-cooking|stack_exchange/cooking.stackexchange.com_en_all_2026-10.zim|Seasoned Advice cooking Q&A|227 MB"
    "stackexchange-outdoors|stack_exchange/outdoors.stackexchange.com_en_all_2026-10.zim|Outdoors & wilderness Q&A|135 MB"
    "stackexchange-gardening|stack_exchange/gardening.stackexchange.com_en_all_2026-10.zim|Gardening & landscaping Q&A|890 MB"
    "stackexchange-linguistics|stack_exchange/linguistics.stackexchange.com_en_all_2026-10.zim|Linguistics Q&A (Sapir-Whorf, sociolinguistics, phonology)|83 MB"
    "stackexchange-psychology|stack_exchange/psychology.stackexchange.com_en_all_2026-10.zim|Psychology & Cognitive Science Q&A|61 MB"
    "stackexchange-latin|stack_exchange/latin.stackexchange.com_mul_all_2026-10.zim|Latin Stack Exchange — grammar, translation, classical philology Q&A|55 MB"
    "stackexchange-literature|stack_exchange/literature.stackexchange.com_en_all_2026-10.zim|Literature Stack Exchange — textual analysis and interpretation Q&A|71 MB"
    "stackexchange-history|stack_exchange/history.stackexchange.com_en_all_2026-10.zim|History Stack Exchange — sourcing, historiography, period-specific Q&A|309 MB"
    "stackexchange-hsm|stack_exchange/hsm.stackexchange.com_en_all_2026-10.zim|History of Science and Mathematics Stack Exchange|48 MB"
    "stackexchange-law|stack_exchange/law.stackexchange.com_en_all_2026-10.zim|Law Stack Exchange — doctrinal, comparative, procedural Q&A|179 MB"
    "stackexchange-music|stack_exchange/music.stackexchange.com_en_all_2026-10.zim|Music Stack Exchange — theory, performance, composition Q&A|329 MB"
    "stackexchange-philosophy|stack_exchange/philosophy.stackexchange.com_en_all_2026-10.zim|Philosophy Stack Exchange — epistemology, metaphysics, ethics Q&A|209 MB"
    "stackexchange-hinduism|stack_exchange/hinduism.stackexchange.com_en_all_2026-10.zim|Hinduism Stack Exchange — scripture, doctrine, practice Q&A|198 MB"
    "stackexchange-buddhism|stack_exchange/buddhism.stackexchange.com_en_all_2026-10.zim|Buddhism Stack Exchange — scripture, doctrine, practice Q&A|80 MB"
    "stackexchange-judaism|stack_exchange/judaism.stackexchange.com_en_all_2026-10.zim|Mi Yodeya — Judaism Stack Exchange: halacha, Torah, Talmud Q&A|290 MB"
    "stackexchange-christianity|stack_exchange/christianity.stackexchange.com_en_all_2026-10.zim|Christianity Stack Exchange — scripture, doctrine, denominational practice Q&A|185 MB"
    "stackexchange-islam|stack_exchange/islam.stackexchange.com_en_all_2026-10.zim|Islam Stack Exchange — Quran, hadith, fiqh, doctrinal practice Q&A|85 MB"
    "stackexchange-biology|stack_exchange/biology.stackexchange.com_en_all_2026-10.zim|Biology Stack Exchange — research-level life sciences Q&A|405 MB"
    "stackexchange-chemistry|stack_exchange/chemistry.stackexchange.com_en_all_2026-10.zim|Chemistry Stack Exchange — mechanism, synthesis, spectroscopy Q&A|401 MB"
    "stackexchange-cs|stack_exchange/cs.stackexchange.com_en_all_2026-10.zim|Computer Science Stack Exchange — applied and theoretical CS Q&A|264 MB"
    "stackexchange-cstheory|stack_exchange/cstheory.stackexchange.com_en_all_2026-10.zim|Theoretical Computer Science Stack Exchange — complexity, algorithms, logic|71 MB"
    "stackexchange-earthscience|stack_exchange/earthscience.stackexchange.com_en_all_2026-10.zim|Earth Science Stack Exchange — geology, meteorology, oceanography Q&A|127 MB"
    "stackexchange-engineering|stack_exchange/engineering.stackexchange.com_en_all_2026-10.zim|Engineering Stack Exchange — mechanical, civil, materials Q&A|247 MB"
    "stackexchange-electronics|stack_exchange/electronics.stackexchange.com_en_all_2026-10.zim|Electrical Engineering Stack Exchange — circuits, signal processing, embedded|4 GB"
    "stackexchange-mattermodeling|stack_exchange/mattermodeling.stackexchange.com_en_all_2026-10.zim|Matter Modeling Stack Exchange — computational materials science, DFT, MD|47 MB"
    "stackexchange-math|stack_exchange/math.stackexchange.com_en_all_2026-08.zim|Mathematics Stack Exchange — the largest math Q&A archive|6.9 GB"
    "stackexchange-physics|stack_exchange/physics.stackexchange.com_en_all_2026-10.zim|Physics Stack Exchange — canonical research-level physics Q&A|1.7 GB"
    "stackexchange-stats|stack_exchange/stats.stackexchange.com_en_all_2026-10.zim|Cross Validated — canonical statistics, ML, and data analysis Q&A|1.5 GB"
    "stackexchange-medicalsciences|stack_exchange/medicalsciences.stackexchange.com_en_all_2026-10.zim|Medical Sciences Stack Exchange — clinical and biomedical Q&A|58 MB"
    "stackexchange-economics|stack_exchange/economics.stackexchange.com_en_all_2026-10.zim|Economics Stack Exchange — theory and applied Q&A|110 MB"
    "stackexchange-academia|stack_exchange/academia.stackexchange.com_en_all_2026-10.zim|Academia Stack Exchange — academic career, teaching and higher ed Q&A|281 MB"
    "stackexchange-politics|stack_exchange/politics.stackexchange.com_en_all_2026-10.zim|Politics Stack Exchange — policy, governance, international relations Q&A|202 MB"
    "stackexchange-ai|stack_exchange/ai.stackexchange.com_en_all_2026-10.zim|Artificial Intelligence Stack Exchange — conceptual and applied AI Q&A|100 MB"
    "stackexchange-datascience|stack_exchange/datascience.stackexchange.com_en_all_2026-10.zim|Data Science Stack Exchange — machine learning and data science Q&A|260 MB"
    "stackexchange-genai|stack_exchange/genai.stackexchange.com_en_all_2026-10.zim|GenAI Stack Exchange — generative AI and LLM usage Q&A|11 MB"
    "stackexchange-devops|stack_exchange/devops.stackexchange.com_en_all_2026-10.zim|DevOps Stack Exchange — CI/CD, containers, infrastructure Q&A|32 MB"
    "stackexchange-scicomp|stack_exchange/scicomp.stackexchange.com_en_all_2026-10.zim|Computational Science Stack Exchange — numerical methods and HPC Q&A|94 MB"
    "stackexchange-quantumcomputing|stack_exchange/quantumcomputing.stackexchange.com_en_all_2026-10.zim|Quantum Computing Stack Exchange|95 MB"
    "stackexchange-dba|stack_exchange/dba.stackexchange.com_en_all_2026-10.zim|Database Administrators Stack Exchange|670 MB"
    "stackexchange-langdev|stack_exchange/langdev.stackexchange.com_en_all_2026-10.zim|Programming Language Design and Implementation Stack Exchange|11 MB"

    # Survival & Self-Sufficiency
    "post-disaster|other/zimgit-post-disaster_en_2024-05.zim|Post-disaster survival library|615 MB"
    "field-medicine|other/zimgit-medicine_en_2024-08.zim|Field & emergency medicine library|67 MB"
    "military-medicine|zimit/irp.fas.org_en_military-medicine_2026-10.zim|FAS military medicine library|62 MB"
    "water|other/zimgit-water_en_2024-08.zim|Water purification & sourcing|20 MB"
    "appropedia|other/appropedia_en_all_maxi_2026-02.zim|Sustainability & appropriate tech|555 MB"
    "energypedia|other/energypedia_en_all_maxi_2026-06.zim|Off-grid energy knowledge|763 MB"
    "wikivoyage|wikivoyage/wikivoyage_en_all_nopic_2026-12.zim|Travel & geography (no images)|266 MB"
    "ifixit|ifixit/ifixit_en_all_2025-12.zim|iFixit repair guides|3.3 GB"

    # Cooking
    "food-preparation|other/zimgit-food-preparation_en_2025-04.zim|Curated recipes & food prep techniques|93 MB"
    "foss-cooking|zimit/foss.cooking_en_all_2026-11.zim|FOSS Cooking recipes|29 MB"
    "public-domain-recipes|zimit/publicdomainrecipes.com_en_all_2026-11.zim|Public domain recipe collection|16 MB"
    "grimgrains|zimit/grimgrains_en_all_2026-11.zim|GrimGrains vegan recipes|25 MB"
    "based-cooking|zimit/based.cooking_en_all_2026-11.zim|Based Cooking recipes|22 MB"

    # Linux
    "archlinux|other/archlinux_en_all_maxi_2026-10.zim|Arch Linux Wiki|37 MB"

    # Programming & API Reference
    "mdn|zimit/developer.mozilla.org_en_all_2026-11.zim|MDN Web Docs — HTML, CSS, JavaScript and Web APIs|560 MB"
    "python-docs|zimit/docs.python.org_en_all_2026-11.zim|docs.python.org — full official Python documentation|3.6 GB"
    "python-peps|zimit/peps.python_en_all_2026-11.zim|Python Enhancement Proposals (PEPs)|8.9 MB"
    "dart-docs|zimit/dart.dev_en_all_2026-11.zim|dart.dev — official Dart documentation|554 MB"
    "lua-docs|zimit/lua.org_en_all_2026-11.zim|lua.org — official Lua site and manuals|362 MB"
    "gobyexample|zimit/gobyexample.com_en_all_2026-10.zim|Go by Example — annotated Go programs|0.3 MB"
    "devhints|zimit/devhints.io_en_all_2026-11.zim|devhints.io — developer cheatsheets|3.5 MB"
    "mankier|zimit/www.mankier.com_en_all_2026-10.zim|ManKier — Linux man pages with explanations|174 MB"
    "opendatastructures|zimit/opendatastructures.org_en_all_2026-05.zim|Open Data Structures — open textbook|111 MB"
    "htdp|zimit/htdp.org_en_all_2026-11.zim|How to Design Programs — open textbook|1.9 MB"
    "freecodecamp|freecodecamp/freecodecamp_en_all_2026-11.zim|freeCodeCamp — curriculum and coding challenges|11 MB"
    "rosetta-code|freecodecamp/freecodecamp_en_rosetta-code_2026-11.zim|Rosetta Code tasks (freeCodeCamp)|10 MB"
    "wikipedia-computer|wikipedia/wikipedia_en_computer_nopic_2026-09.zim|Wikipedia — Computing subset, incl. AI and machine learning articles (no images)|493 MB"

    # Reference
    "wiktionary|wiktionary/wiktionary_en_all_nopic_2026-11.zim|English dictionary & thesaurus|14 GB"
    "wikipedia-history|wikipedia/wikipedia_en_history_nopic_2026-10.zim|Wikipedia — History topic subset (no images)|736 MB"
    "wikipedia-molcell|wikipedia/wikipedia_en_molcell_nopic_2026-10.zim|Wikipedia — Molecular and cell biology subset (no images)|339 MB"
    "wikipedia-chemistry|wikipedia/wikipedia_en_chemistry_nopic_2026-10.zim|Wikipedia — Chemistry subset (no images)|132 MB"
    "wikipedia-mathematics|wikipedia/wikipedia_en_mathematics_nopic_2026-09.zim|Wikipedia — Mathematics subset (no images)|349 MB"
    "wikipedia-physics|wikipedia/wikipedia_en_physics_nopic_2026-10.zim|Wikipedia — Physics subset (no images)|306 MB"
    "wikipedia-geography|wikipedia/wikipedia_en_geography_nopic_2026-10.zim|Wikipedia — Geography subset (no images)|586 MB"
    "wikipedia-sociology|wikipedia/wikipedia_en_sociology_nopic_2026-10.zim|Wikipedia — Sociology subset (no images)|239 MB"
    "libretexts-biology|libretexts/libretexts.org_en_bio_2025-01.zim|LibreTexts — Biology open textbooks (molecular, cellular, organismal, ecology)|2.1 GB"
    "libretexts-chemistry|libretexts/libretexts.org_en_chem_2025-01.zim|LibreTexts — Chemistry open textbooks (general, organic, inorganic, physical, analytical)|2 GB"
    "libretexts-engineering|libretexts/libretexts.org_en_eng_2025-01.zim|LibreTexts — Engineering open textbooks (mechanical, civil, electrical, chemical)|647 MB"
    "libretexts-mathematics|libretexts/libretexts.org_en_math_2026-01.zim|LibreTexts — Mathematics open textbooks (analysis, algebra, topology, applied)|792 MB"
    "libretexts-physics|libretexts/libretexts.org_en_phys_2026-01.zim|LibreTexts — Physics open textbooks (classical, quantum, thermal, modern)|534 MB"
    "libretexts-statistics|libretexts/libretexts.org_en_stats_2026-01.zim|LibreTexts — Statistics open textbooks (probability, inference, applied)|206 MB"
    "libretexts-medicine|libretexts/libretexts.org_en_med_2025-01.zim|LibreTexts — Medicine open textbooks (anatomy, physiology, pathology, pharmacology)|1.1 GB"
    "libretexts-k12|libretexts/libretexts.org_en_k12_2026-01.zim|LibreTexts — K-12 open educational resources|353 MB"
    "planetmath|zimit/planetmath.org_en_all_2026-11.zim|PlanetMath — community mathematics encyclopedia with formal definitions and proofs|21 MB"
    "algorithms-erickson|zimit/jeffe.cs.illinois.edu_en_all_2026-09.zim|Jeff Erickson — Algorithms textbook and lecture notes (UIUC)|493 MB"
    "learningstats-r|zimit/learningstatisticswithr.com_en_all_2026-10.zim|Learning Statistics with R — Danielle Navarro's open textbook with R practicum|18 MB"
    "surviving-residency|videos/quickguidesformedicine_en_all_2026-11.zim|Surviving Residency — quick clinical guides for medical trainees|503 MB"
    "librepathology|other/librepathology_en_all_maxi_2026-11.zim|Libre Pathology — open pathology knowledge base|76 MB"
    "mutopia-project|zimit/mutopiaproject.org_en_all_2026-11.zim|Mutopia Project — 2100+ free classical music scores|6.2 GB"
    "open-music-theory|zimit/openmusictheory.com_en_all_2026-12.zim|Open Music Theory — open-access theory textbook|74 MB"
    "internet-encyclopedia-philosophy|zimit/internet-encyclopedia-philosophy_en_all_2026-11.zim|Internet Encyclopedia of Philosophy — peer-reviewed academic reference|118 MB"
    "encyclopedia-environment|zimit/encyclopedie-environnement.org_en_all_2026-11.zim|Encyclopedia of the Environment — peer-reviewed environmental science|4 GB"
    "cd3wd|zimit/cd3wdproject.org_en_all_2026-11.zim|CD3WD — sustainable development and appropriate technology archive|546 MB"

    # Anthropology & Humanities
    "ted-anthropology|ted/ted_mul_anthropology_2026-09.zim|TED — Anthropology (talks & lectures)|622 MB"
    "ted-archaeology|ted/ted_mul_archaeology_2026-09.zim|TED — Archaeology (dig sites, methodology)|300 MB"
    "ted-asia|ted/ted_mul_asia_2026-09.zim|TED — Asia (talks on Asian societies, politics, culture)|588 MB"
    "ted-middle-east|ted/ted_mul_middle-east_2026-09.zim|TED — Middle East (talks on MENA region)|1 GB"
    "ted-music|ted/ted_mul_music_2026-09.zim|TED — Music (talks on performance, composition, cognition)|3.9 GB"
    "ted-philosophy|ted/ted_mul_philosophy_2026-09.zim|TED — Philosophy (talks on analytic, continental, applied traditions)|1.5 GB"
    "ted-ethics|ted/ted_mul_ethics_2026-09.zim|TED — Ethics (talks on applied and normative ethics)|800 MB"
    "ted-religion|ted/ted_mul_religion_2026-09.zim|TED — Religion (talks on comparative and lived religion)|1.6 GB"
    "ted-christianity|ted/ted_mul_christianity_2026-09.zim|TED — Christianity (talks on Christian thought, history, practice)|191 MB"
    "ted-islam|ted/ted_mul_islam_2026-09.zim|TED — Islam (talks on Islamic thought, history, practice)|182 MB"
    "ted-brain|ted/ted_mul_brain_2026-09.zim|TED — Brain (neuroscience, cognition, consciousness talks)|4.1 GB"
    "ted-economics|ted/ted_mul_economics_2026-09.zim|TED — Economics (markets, incentives, inequality, policy)|4.5 GB"
    "ted-behavioral-economics|ted/ted_mul_behavioral-economics_2026-09.zim|TED — Behavioural Economics (decision-making, psychology of choice)|427 MB"
    "ted-education|ted/ted_mul_education_2026-09.zim|TED — Education (learning, teaching, educational systems)|8.2 GB"
    "ted-environment|ted/ted_mul_environment_2026-09.zim|TED — Environment (climate, sustainability, conservation)|5.8 GB"
    "ted-government|ted/ted_mul_government_2026-09.zim|TED — Government (governance, policy, political institutions)|4.5 GB"
    "ted-international-development|ted/ted_mul_international-development_2026-09.zim|TED — International Development (poverty, aid, SDGs)|1.5 GB"
    "ted-politics|ted/ted_mul_politics_2026-09.zim|TED — Politics (ideologies, movements, political analysis)|5.2 GB"
    "ted-international-relations|ted/ted_mul_international-relations_2026-09.zim|TED — International Relations (diplomacy, conflict, global governance)|617 MB"
    "ted-public-health|ted/ted_mul_public-health_2026-09.zim|TED — Public Health (epidemiology, health policy, social determinants)|2.2 GB"
    "ted-sociology|ted/ted_mul_sociology_2026-09.zim|TED — Sociology (social behaviour, institutions, inequality)|475 MB"
    "ted-ai|ted/ted_mul_ai_2026-09.zim|TED — AI (talks on artificial intelligence)|3.6 GB"
    "ted-machine-learning|ted/ted_mul_machine-learning_2026-09.zim|TED — Machine Learning (talks on ML and its uses)|1.4 GB"
    "ted-computers|ted/ted_mul_computers_2026-09.zim|TED — Computers (talks on computing and its history)|3 GB"

    # Project Gutenberg (by Library of Congress category)
    "gutenberg|gutenberg/gutenberg_en_all_2025-11.zim|Project Gutenberg — all English books|206 GB"
    "gutenberg-fiction|gutenberg/gutenberg_en_lcc-pz_2026-03.zim|Gutenberg — Fiction & Juvenile|18 GB"
    "gutenberg-literature|gutenberg/gutenberg_en_lcc-ps_2026-03.zim|Gutenberg — American Literature|15 GB"
    "gutenberg-british-lit|gutenberg/gutenberg_en_lcc-pr_2026-03.zim|Gutenberg — English Literature|15 GB"
    "gutenberg-history|gutenberg/gutenberg_en_lcc-d_2025-12.zim|Gutenberg — World History|37 GB"
    "gutenberg-us-history|gutenberg/gutenberg_en_lcc-e_2026-03.zim|Gutenberg — US History|9.5 GB"
    "gutenberg-science|gutenberg/gutenberg_en_lcc-q_2026-03.zim|Gutenberg — Science|17 GB"
    # (LoC class B bundles philosophy, psychology and religion together.
    #  The label reflects all three so culture-and-personality /
    #  psychological-anthropology traditions surface for the right users.)
    # Project Gutenberg (by Library of Congress category)
    "gutenberg-philosophy|gutenberg/gutenberg_en_lcc-b_2026-03.zim|Gutenberg — Philosophy, Psychology & Religion|5.9 GB"
    "gutenberg-social-science|gutenberg/gutenberg_en_lcc-h_2026-03.zim|Gutenberg — Social Sciences|4.2 GB"
    "gutenberg-poetry|gutenberg/gutenberg_en_lcc-pq_2026-03.zim|Gutenberg — French/Italian/Spanish Lit|3.8 GB"
    "gutenberg-law|gutenberg/gutenberg_en_lcc-k_2026-03.zim|Gutenberg — Law|235 MB"
    "gutenberg-medicine|gutenberg/gutenberg_en_lcc-r_2026-03.zim|Gutenberg — Medicine|1.9 GB"
    "gutenberg-music|gutenberg/gutenberg_en_lcc-m_2026-03.zim|Gutenberg — Music|3.7 GB"
    "gutenberg-art|gutenberg/gutenberg_en_lcc-n_2026-03.zim|Gutenberg — Fine Arts|21 GB"
    "gutenberg-military|gutenberg/gutenberg_en_lcc-u_2026-03.zim|Gutenberg — Military Science|1.2 GB"
    # (LoC class G bundles geography, anthropology, ethnology, archaeology,
    #  folklore and recreation together. The label reflects that so users
    #  searching for anthropology find this package.)
    # Project Gutenberg (by Library of Congress category)
    "gutenberg-geography|gutenberg/gutenberg_en_lcc-g_2026-03.zim|Gutenberg — Geography, Anthropology & Recreation|7.5 GB"
    "gutenberg-technology|gutenberg/gutenberg_en_lcc-t_2026-03.zim|Gutenberg — Technology|12 GB"
    "gutenberg-education|gutenberg/gutenberg_en_lcc-l_2026-03.zim|Gutenberg — Education|600 MB"
    "gutenberg-political|gutenberg/gutenberg_en_lcc-j_2026-03.zim|Gutenberg — Political Science|435 MB"
    "gutenberg-c|gutenberg/gutenberg_en_lcc-c_2025-12.zim|Gutenberg — Auxiliary sciences of history (archaeology, epigraphy, numismatics)|1.2 GB"
    "gutenberg-pa|gutenberg/gutenberg_en_lcc-pa_2026-03.zim|Gutenberg — Greek and Latin language and literature|498 MB"
    "gutenberg-pc|gutenberg/gutenberg_en_lcc-pc_2026-03.zim|Gutenberg — Romance languages and philology|172 MB"
    "gutenberg-pl|gutenberg/gutenberg_en_lcc-pl_2026-03.zim|Gutenberg — Eastern Asian, African and Oceanian languages and literatures|102 MB"
    "gutenberg-pn|gutenberg/gutenberg_en_lcc-pn_2026-03.zim|Gutenberg — Literature (general), drama, criticism, journalism|3 GB"
    "gutenberg-pt|gutenberg/gutenberg_en_lcc-pt_2026-03.zim|Gutenberg — Germanic and Scandinavian literatures|724 MB"
)

# --- Built from a website (crawl entries) ---
# Sites Kiwix publishes no ZIM for. Krull builds the ZIM on this machine:
# the Library page (Krull Home) crawls the site and installs the result as
# zim/<KEY>_<YYYY-MM-DD>.zim, and offers Rebuild later to crawl it again
# (the old file is replaced only after the new one is complete). See
# krull-home/server/lib/crawler.ts and TECHNICAL.md "Building a ZIM from a
# website". From a terminal, `./scripts/download-knowledge.sh <KEY>` asks the
# running Krull Home to queue the build.
#
# Each entry: KEY|SEED_URL|DESCRIPTION|SIZE|CRAWLER|OPTIONS
#   KEY       letters, digits and dashes; also the ZIM file's name
#   SEED_URL  where the crawl starts (also the ZIM's main page)
#   SIZE      an estimate, shown before the first build
#   CRAWLER   zimit (default, empty means zimit): Kiwix's own crawler
#             (ghcr.io/openzim/zimit), a full browser copy of the pages with
#             their styles and images. e2e: for sites zimit cannot get
#             through (CAPTCHA, bot walls, logins); every page is read by
#             e2e-proof-mcp inside krull-web-broker and written as a
#             text-only ZIM with an index page.
#   OPTIONS   space-separated key=value, all optional (the last field, so a
#             value may contain "|", as a regex alternation does):
#             name=TEXT     the name shown (and the ZIM title, 30 characters
#                           at most); _ stands for a space
#             scope=URL     stay under this URL prefix (default: the seed's
#                           folder, e.g. https://site/docs/ for .../docs/x)
#             limit=N       at most N pages (default 5000 zimit, 200 e2e)
#             exclude=REGEX zimit only: skip page URLs matching it
#             sitemap=URL   zimit only: also queue the pages a sitemap lists
#             session=NAME  e2e only: read through a saved e2e-proof-mcp
#                           login session, which must be named crawl-<...>
#                           (captured by you in a headed window with
#                           session_login; Krull never handles credentials)
# The crawl never leaves the scope (same scheme, host and path prefix).
CRAWL=(
    # Built from websites
    "comfyui-docs|https://docs.comfy.org/|ComfyUI documentation (docs.comfy.org), English pages: installation, interface, tutorials, built-in nodes, custom nodes and the API|~1.9 GB|zimit|name=ComfyUI_docs exclude=^https?://docs\.comfy\.org/(zh|ja|ko|es|ru|de|fr|pt|it|zh-CN|zh-TW)(/|$) sitemap=https://docs.comfy.org/sitemap.xml"
)

# --- Bundles ---
print_bundles() {
    echo "Bundles (download multiple packages at once):"
    echo ""
    echo "  dev-essentials    Core developer docs (~13 MB)"
    echo "                    python, javascript, typescript, node, git, docker, bash"
    echo ""
    echo "  web-dev           Web development stack (~31 MB)"
    echo "                    javascript, typescript, react, nextjs, tailwindcss, css, html,"
    echo "                    svg, node, php, phpunit, mariadb"
    echo ""
    echo "  krull-stack       Everything this repo actually uses (~22 MB)"
    echo "                    docker, bash, python, fastapi, typescript, javascript, node,"
    echo "                    vite, nginx, html, css, svg, git"
    echo ""
    echo "  data-science      Data science & ML (~70 MB)"
    echo "                    python, numpy, pandas, scikit"
    echo ""
    echo "  programming-languages  Language references (~77 MB)"
    echo "                    c, cpp, java, kotlin, dart, ruby, haskell, lua, perl, r,"
    echo "                    julia, scala, elixir, erlang, zig, rust, go, python"
    echo ""
    echo "  ai-ml             AI, machine learning & data (~2.5 GB)"
    echo "                    pytorch, tensorflow, numpy, pandas, scikit, matplotlib,"
    echo "                    polars, stackexchange-ai, stackexchange-datascience,"
    echo "                    stackexchange-genai, stackexchange-stats, wikipedia-computer"
    echo ""
    echo "  devops-infra      Infrastructure & DevOps (~94 MB)"
    echo "                    docker, kubernetes, kubectl, terraform, opentofu, ansible,"
    echo "                    nginx, haproxy, stackexchange-devops"
    echo ""
    echo "  sysadmin          System administration (~5.5 GB)"
    echo "                    archlinux, stackexchange-unix, stackexchange-serverfault"
    echo ""
    echo "  community         Developer Q&A (~5 GB)"
    echo "                    stackexchange-unix, stackexchange-codereview,"
    echo "                    stackexchange-security, stackexchange-softeng"
    echo ""
    echo "  survival-essentials Survival, navigation, medicine, self-sufficiency (~1.9 GB)"
    echo "                    post-disaster, field-medicine, military-medicine, water,"
    echo "                    food-preparation, stackexchange-outdoors, appropedia, wikivoyage"
    echo ""
    echo "  cooking-essentials  Cooking knowledge & recipes (~360 MB)"
    echo "                    food-preparation, stackexchange-cooking, public-domain-recipes"
    echo ""
    echo "  gutenberg-essentials  Classic literature & reference (~65 GB)"
    echo "                    fiction, american lit, english lit, poetry, philosophy"
    echo ""
    echo "  gutenberg-stem    Science, technology, medicine (~22 GB)"
    echo "                    science, technology, medicine"
    echo ""
    echo "  gutenberg-all-english  All 18 LoC categories as resumable pieces (~212 GB)"
    echo "                    Equivalent to the 206 GB gutenberg monolith but"
    echo "                    downloadable as 18 separate resumable files."
    echo ""
    echo "  oxford-anthropology  Cultural, archaeological, linguistic & psychological (~24 GB)"
    echo "                    gutenberg-geography (LoC G: anthropology/ethnology/folklore),"
    echo "                    gutenberg-social-science (Durkheim, Weber, functionalism),"
    echo "                    gutenberg-philosophy (philosophy, psychology, religion),"
    echo "                    ted-anthropology, ted-archaeology,"
    echo "                    stackexchange-linguistics, stackexchange-psychology."
    echo "                    For biological/physical anthropology install a Wikipedia package."
    echo ""
    echo "  world-religions   Popular religious texts, references and lectures (~9 GB)"
    echo "                    gutenberg-philosophy (LoC B: KJV Bible, Augustine, Aquinas,"
    echo "                    Zarathustra, theology classics),"
    echo "                    stackexchange-christianity, stackexchange-islam,"
    echo "                    stackexchange-judaism, stackexchange-hinduism,"
    echo "                    stackexchange-buddhism,"
    echo "                    ted-religion, ted-christianity, ted-islam."
    echo ""
}

get_bundle_keys() {
    case "$1" in
        dev-essentials)
            echo "devdocs-python devdocs-javascript devdocs-typescript devdocs-node devdocs-git devdocs-docker devdocs-bash"
            ;;
        web-dev)
            echo "devdocs-javascript devdocs-typescript devdocs-react devdocs-nextjs devdocs-tailwindcss devdocs-css devdocs-html devdocs-svg devdocs-node devdocs-php devdocs-phpunit devdocs-mariadb"
            ;;
        krull-stack)
            echo "devdocs-docker devdocs-bash devdocs-python devdocs-fastapi devdocs-typescript devdocs-javascript devdocs-node devdocs-vite devdocs-nginx devdocs-html devdocs-css devdocs-svg devdocs-git"
            ;;
        data-science)
            echo "devdocs-python devdocs-numpy devdocs-pandas devdocs-scikit"
            ;;
        programming-languages)
            echo "devdocs-c devdocs-cpp devdocs-java devdocs-kotlin devdocs-dart devdocs-ruby devdocs-haskell devdocs-lua devdocs-perl devdocs-r devdocs-julia devdocs-scala devdocs-elixir devdocs-erlang devdocs-zig devdocs-rust devdocs-go devdocs-python"
            ;;
        ai-ml)
            echo "devdocs-pytorch devdocs-tensorflow devdocs-numpy devdocs-pandas devdocs-scikit devdocs-matplotlib devdocs-polars stackexchange-ai stackexchange-datascience stackexchange-genai stackexchange-stats wikipedia-computer"
            ;;
        devops-infra)
            echo "devdocs-docker devdocs-kubernetes devdocs-kubectl devdocs-terraform devdocs-opentofu devdocs-ansible devdocs-nginx devdocs-haproxy stackexchange-devops"
            ;;
        sysadmin)
            echo "archlinux stackexchange-unix stackexchange-serverfault"
            ;;
        community)
            echo "stackexchange-unix stackexchange-codereview stackexchange-security stackexchange-softeng"
            ;;
        survival-essentials)
            echo "post-disaster field-medicine military-medicine water food-preparation stackexchange-outdoors appropedia wikivoyage"
            ;;
        cooking-essentials)
            echo "food-preparation stackexchange-cooking public-domain-recipes"
            ;;
        gutenberg-essentials)
            echo "gutenberg-fiction gutenberg-literature gutenberg-british-lit gutenberg-poetry gutenberg-philosophy"
            ;;
        gutenberg-stem)
            echo "gutenberg-science gutenberg-technology gutenberg-medicine"
            ;;
        gutenberg-all-english)
            echo "gutenberg-fiction gutenberg-literature gutenberg-british-lit gutenberg-history gutenberg-us-history gutenberg-science gutenberg-philosophy gutenberg-social-science gutenberg-poetry gutenberg-law gutenberg-medicine gutenberg-music gutenberg-art gutenberg-military gutenberg-geography gutenberg-technology gutenberg-education gutenberg-political"
            ;;
        # oxford-anthropology maps to the four-field model of anthropology:
        #   cultural/social → gutenberg-geography (LCC G: anthropology,
        #                     ethnology, folklore) + gutenberg-social-science
        #                     (LCC H: Durkheim/Weber/functionalism) + ted-anthropology
        #   archaeological  → ted-archaeology + archaeology material inside LCC G
        #   linguistic      → stackexchange-linguistics
        #   psychological   → gutenberg-philosophy (LCC B: philosophy, psychology,
        #                     religion) + stackexchange-psychology
        # Biological/physical anthropology is not covered — no dedicated ZIM
        # exists upstream; install a Wikipedia package for that subfield.
        oxford-anthropology)
            echo "gutenberg-geography gutenberg-social-science gutenberg-philosophy ted-anthropology ted-archaeology stackexchange-linguistics stackexchange-psychology"
            ;;
        # --- Oxford University graduate bundles (Humanities division) ---
        # Produced by the oxford-bundles skill's bodleian-librarian +
        # tutor-magister + catalog-archivist pipeline on 2026-04-08.
        # oxford-anthropology is the renamed `anthropology` bundle, kept
        # in the Oxford namespace for a consistent /library experience.
        # Subjects with no Kiwix coverage (Oncology, Paediatrics, Clinical
        # Psychiatry, Surgical Sciences, etc.) are in the MPLS/Medical divs.
        # NB: each case body is exactly one echo — no inline comments,
        # no blank lines. The catalog.ts parser regex is strict about this.
        oxford-archaeology)
            echo "ted-archaeology gutenberg-geography"
            ;;
        oxford-history-of-art)
            echo "gutenberg-art"
            ;;
        oxford-asian-middle-eastern-studies)
            echo "ted-asia ted-middle-east gutenberg-history gutenberg-pl"
            ;;
        oxford-classics)
            echo "gutenberg-pa stackexchange-latin gutenberg-history"
            ;;
        oxford-english-language-literature)
            echo "gutenberg-british-lit gutenberg-literature gutenberg-pn stackexchange-literature"
            ;;
        oxford-history)
            echo "gutenberg-history gutenberg-us-history gutenberg-c wikipedia-history stackexchange-history stackexchange-hsm"
            ;;
        oxford-law)
            echo "gutenberg-law stackexchange-law"
            ;;
        oxford-linguistics)
            echo "stackexchange-linguistics wiktionary stackexchange-latin gutenberg-pa"
            ;;
        oxford-medieval-modern-languages)
            echo "gutenberg-poetry gutenberg-pt gutenberg-pc"
            ;;
        oxford-music)
            echo "gutenberg-music mutopia-project open-music-theory stackexchange-music ted-music"
            ;;
        oxford-philosophy)
            echo "gutenberg-philosophy internet-encyclopedia-philosophy stackexchange-philosophy ted-philosophy ted-ethics"
            ;;
        oxford-theology-religion)
            echo "gutenberg-philosophy stackexchange-hinduism stackexchange-buddhism stackexchange-judaism ted-religion"
            ;;
        world-religions)
            echo "gutenberg-philosophy stackexchange-christianity stackexchange-islam stackexchange-judaism stackexchange-hinduism stackexchange-buddhism ted-religion ted-christianity ted-islam"
            ;;
        oxford-fine-art)
            echo "gutenberg-art"
            ;;
        # --- Oxford Mathematical, Physical and Life Sciences ---
        oxford-biology)
            echo "libretexts-biology stackexchange-biology wikipedia-molcell gutenberg-science"
            ;;
        oxford-chemistry)
            echo "libretexts-chemistry stackexchange-chemistry wikipedia-chemistry gutenberg-science"
            ;;
        oxford-computer-science)
            echo "algorithms-erickson stackexchange-cs stackexchange-cstheory stackoverflow"
            ;;
        oxford-earth-sciences)
            echo "stackexchange-earthscience gutenberg-geography gutenberg-science"
            ;;
        oxford-engineering)
            echo "libretexts-engineering stackexchange-engineering stackexchange-electronics gutenberg-technology"
            ;;
        oxford-materials)
            echo "stackexchange-mattermodeling gutenberg-technology gutenberg-science"
            ;;
        oxford-mathematics)
            echo "stackexchange-math libretexts-mathematics planetmath wikipedia-mathematics gutenberg-science"
            ;;
        oxford-physics)
            echo "libretexts-physics stackexchange-physics wikipedia-physics gutenberg-science"
            ;;
        oxford-statistics)
            echo "stackexchange-stats libretexts-statistics learningstats-r"
            ;;
        # --- Oxford Medical Sciences (Clinical Psychology has no Kiwix coverage) ---
        oxford-clinical-medicine)
            echo "libretexts-medicine stackexchange-medicalsciences surviving-residency field-medicine military-medicine gutenberg-medicine"
            ;;
        oxford-clinical-neurosciences)
            echo "ted-brain stackexchange-psychology libretexts-medicine gutenberg-medicine"
            ;;
        oxford-medicine)
            echo "libretexts-medicine librepathology stackexchange-medicalsciences surviving-residency gutenberg-medicine field-medicine military-medicine"
            ;;
        oxford-neuroscience)
            echo "ted-brain stackexchange-psychology libretexts-medicine"
            ;;
        # --- Oxford Social Sciences ---
        oxford-economics)
            echo "gutenberg-social-science stackexchange-economics ted-economics ted-behavioral-economics"
            ;;
        oxford-education)
            echo "gutenberg-education ted-education stackexchange-academia libretexts-k12"
            ;;
        oxford-geography-environment)
            echo "gutenberg-geography wikipedia-geography encyclopedia-environment ted-environment wikivoyage"
            ;;
        oxford-global-area-studies)
            echo "ted-asia ted-middle-east gutenberg-history gutenberg-pl"
            ;;
        oxford-government)
            echo "gutenberg-political ted-government stackexchange-politics"
            ;;
        oxford-international-development)
            echo "ted-international-development cd3wd gutenberg-social-science appropedia"
            ;;
        oxford-politics-international-relations)
            echo "gutenberg-political ted-politics ted-international-relations stackexchange-politics"
            ;;
        oxford-social-policy-intervention)
            echo "ted-public-health gutenberg-social-science appropedia"
            ;;
        oxford-sociology)
            echo "gutenberg-social-science ted-sociology wikipedia-sociology"
            ;;
        *)
            echo ""
            ;;
    esac
}

# --- Functions ---
print_usage() {
    echo "Usage: $0 <package|bundle> [package2 ...]"
    echo ""
    echo "Packages:"
    echo ""
    echo "  Developer Documentation:"
    for entry in "${CATALOG[@]}"; do
        IFS='|' read -r key file desc size <<< "$entry"
        case "$key" in devdocs-*)
            printf "    %-25s %s (%s)\n" "$key" "$desc" "$size"
            ;;
        esac
    done
    echo ""
    echo "  Stack Exchange:"
    for entry in "${CATALOG[@]}"; do
        IFS='|' read -r key file desc size <<< "$entry"
        case "$key" in stackexchange-*|stackoverflow)
            printf "    %-25s %s (%s)\n" "$key" "$desc" "$size"
            ;;
        esac
    done
    echo ""
    echo "  Survival & Self-Sufficiency:"
    for entry in "${CATALOG[@]}"; do
        IFS='|' read -r key file desc size <<< "$entry"
        case "$key" in post-disaster|field-medicine|military-medicine|water|appropedia|energypedia|wikivoyage|ifixit)
            printf "    %-25s %s (%s)\n" "$key" "$desc" "$size"
            ;;
        esac
    done
    echo ""
    echo "  Cooking:"
    for entry in "${CATALOG[@]}"; do
        IFS='|' read -r key file desc size <<< "$entry"
        case "$key" in food-preparation|foss-cooking|public-domain-recipes|grimgrains|based-cooking)
            printf "    %-25s %s (%s)\n" "$key" "$desc" "$size"
            ;;
        esac
    done
    echo ""
    echo "  Linux:"
    for entry in "${CATALOG[@]}"; do
        IFS='|' read -r key file desc size <<< "$entry"
        case "$key" in archlinux)
            printf "    %-25s %s (%s)\n" "$key" "$desc" "$size"
            ;;
        esac
    done
    echo ""
    echo "  Programming & API Reference:"
    for entry in "${CATALOG[@]}"; do
        IFS='|' read -r key file desc size <<< "$entry"
        case "$key" in mdn|python-docs|python-peps|dart-docs|lua-docs|gobyexample|devhints|mankier|opendatastructures|htdp|freecodecamp|rosetta-code)
            printf "    %-25s %s (%s)\n" "$key" "$desc" "$size"
            ;;
        esac
    done
    echo ""
    echo "  Reference:"
    for entry in "${CATALOG[@]}"; do
        IFS='|' read -r key file desc size <<< "$entry"
        case "$key" in wiktionary|wikipedia-*|libretexts-*)
            printf "    %-25s %s (%s)\n" "$key" "$desc" "$size"
            ;;
        esac
    done
    echo ""
    echo "  Anthropology & Humanities:"
    for entry in "${CATALOG[@]}"; do
        IFS='|' read -r key file desc size <<< "$entry"
        case "$key" in ted-*)
            printf "    %-25s %s (%s)\n" "$key" "$desc" "$size"
            ;;
        esac
    done
    echo ""
    echo "  Project Gutenberg (60,000+ free books):"
    for entry in "${CATALOG[@]}"; do
        IFS='|' read -r key file desc size <<< "$entry"
        case "$key" in gutenberg*)
            printf "    %-25s %s (%s)\n" "$key" "$desc" "$size"
            ;;
        esac
    done
    echo ""
    echo "  Built from a website (crawled by Krull Home, see the CRAWL list):"
    for entry in "${CRAWL[@]}"; do
        IFS='|' read -r key seed desc size crawler _ <<< "$entry"
        printf "    %-25s %s (%s, %s from %s)\n" "$key" "$desc" "$size" "${crawler:-zimit}" "$seed"
    done
    echo ""
    print_bundles
    echo "Examples:"
    echo "  $0 devdocs-python devdocs-git       # Download two packages"
    echo "  $0 dev-essentials                    # Download the developer essentials bundle"
    echo "  $0 archlinux stackexchange-unix      # Download Arch Wiki + Unix Q&A"
    echo ""
    echo "After downloading, restart Kiwix: docker restart krull-kiwix"
}

# A crawl entry's key, or nothing.
crawl_entry() {
    local entry k
    for entry in "${CRAWL[@]}"; do
        IFS='|' read -r k _ <<< "$entry"
        if [ "$k" = "$1" ]; then
            echo "$entry"
            return 0
        fi
    done
    return 1
}

# Crawl entries run in Krull Home, which holds the Docker access a crawl
# needs (this script runs as you, and inside Krull Home as the repo owner
# with no Docker socket). Ask it to queue the build and follow it there.
queue_crawl() {
    local key="$1" url="${KRULL_HOME_URL:-http://127.0.0.1:8000}" reply
    if ! reply=$(timeout 20 curl -sS --fail-with-body -X POST "$url/api/library/install" \
            -H 'Content-Type: application/json' \
            --data "{\"kind\":\"knowledge\",\"key\":\"$key\"}" 2>&1); then
        echo "[-] $key is built from a website by Krull Home, which did not answer at $url: $reply"
        echo "    Start the stack (./krull start), then open $url/library and click Build."
        return 1
    fi
    echo "[*] Queued in Krull Home: $key is crawled there and installed when it is done."
    echo "    Follow it on $url/library (reply: $reply)"
}

download_package() {
    local key="$1"
    local file=""
    local desc=""
    local size=""


    for entry in "${CATALOG[@]}"; do
        IFS='|' read -r k f d s <<< "$entry"
        if [ "$k" = "$key" ]; then
            file="$f"
            desc="$d"
            size="$s"
            break
        fi
    done

    if [ -z "$file" ]; then
        echo "[-] Unknown package: $key"
        return 1
    fi

    local filename
    filename=$(basename "$file")

    # Upstream drift: download.kiwix.org keeps only the last few dated
    # editions of each book, so a pinned file eventually 404s. Prefer a
    # same-book edition already on disk that is at least as new as the
    # pin (left by an earlier fallback); otherwise, when the pinned URL
    # is gone, switch to the newest dated edition in the directory
    # listing. Everything below (resume, size check, ETag sidecar) then
    # runs unchanged on the chosen file.
    if [ ! -f "$ZIM_DIR/$filename" ]; then
        local local_ed
        local_ed=$(kiwix_local_edition "$ZIM_DIR" "$filename")
        if [ -n "$local_ed" ]; then
            file="$(dirname "$file")/$local_ed"
            filename="$local_ed"
        else
            local status newest
            status=$(kiwix_url_status "https://download.kiwix.org/zim/$file")
            if [ "$status" = "404" ]; then
                newest=$(kiwix_newest_edition "$file")
                if [ -n "$newest" ] && [ "$newest" != "$file" ]; then
                    echo "[~] $filename is no longer on download.kiwix.org; using newest edition $(basename "$newest")"
                    file="$newest"
                    filename=$(basename "$newest")
                fi
            fi
        fi
    fi

    # Compare on-disk size to the catalog's expected size. Only
    # shortcircuit as "already downloaded" when the local file is at
    # least as large as expected — otherwise fall through so curl -C -
    # can resume a previous partial download. Without this check a
    # 20 GB file interrupted at 873 MB would be reported as "already
    # downloaded" and the bundle install would fail validation.
    if [ -f "$ZIM_DIR/$filename" ]; then
        local have_bytes want_bytes
        have_bytes=$(stat -c%s "$ZIM_DIR/$filename" 2>/dev/null || stat -f%z "$ZIM_DIR/$filename" 2>/dev/null || echo 0)
        want_bytes=$(dl_parse_size "$size")
        # Allow a ~5% slack because catalog sizes are human-rounded
        # ("20 GB") and the real file may be a bit smaller. An aria2
        # partial (it has a .aria2 control file) can be full size with
        # holes, so it is never done.
        if [ "$want_bytes" -gt 0 ] && [ "$have_bytes" -ge "$((want_bytes * 95 / 100))" ] \
            && [ ! -f "$ZIM_DIR/$filename.aria2" ]; then
            echo "[+] Already downloaded: $desc ($filename)"
            return 0
        fi
        echo "[~] Resuming partial download: $desc ($(($have_bytes / 1024 / 1024)) MB of $size)"
    fi

    echo "[*] Downloading: $desc ($size)"
    echo "    File: $filename"

    # Declare this file in the progress manifest so the library page
    # can compute percent by stat-ing it. dl_run_curl wraps curl with
    # --fail and logs bad URLs to errors.jsonl on failure.
    dl_state_add "$ZIM_DIR/$filename" "$(dl_parse_size "$size")"
    if ! dl_run_curl "$ZIM_DIR/$filename" \
        "https://download.kiwix.org/zim/$file" \
        --progress-bar; then
        # Keep a partial file for the next run to resume (dl_run_curl wipes
        # it first if the upstream file changed); only an empty one goes.
        if [ -s "$ZIM_DIR/$filename" ]; then
            echo "[-] Download failed after retries: $filename (partial kept; the next run resumes it)"
        else
            rm -f "$ZIM_DIR/$filename"
            echo "[-] Download failed: $filename (the catalog URL may be stale upstream)"
        fi
        return 1
    fi

    echo "[+] Done: $filename"
    echo ""
}

# --- Main ---
if [ $# -eq 0 ]; then
    print_usage
    exit 1
fi

PACKAGES=""

for arg in "$@"; do
    # Check if it's a bundle
    bundle_keys=$(get_bundle_keys "$arg")
    if [ -n "$bundle_keys" ]; then
        PACKAGES="$PACKAGES $bundle_keys"
    else
        PACKAGES="$PACKAGES $arg"
    fi
done

# Remove duplicates while preserving order
PACKAGES=$(echo "$PACKAGES" | tr ' ' '\n' | awk '!seen[$0]++' | tr '\n' ' ')

# Crawl entries are queued in Krull Home (queue_crawl), before and apart
# from the downloads below: they must not touch the download state file,
# whose active slot Krull Home owns while it runs them.
CRAWL_FAIL=0
DOWNLOADS=""
for pkg in $PACKAGES; do
    if crawl_entry "$pkg" >/dev/null; then
        queue_crawl "$pkg" || CRAWL_FAIL=1
    else
        DOWNLOADS="$DOWNLOADS $pkg"
    fi
done
if [ -z "${DOWNLOADS// /}" ]; then
    exit "$CRAWL_FAIL"
fi
PACKAGES="$DOWNLOADS"

# Label the active entry with the first argument the user passed —
# that way a bundle install shows up as the bundle name instead of
# the first expanded member.
DL_LABEL="$1"
PKG_COUNT=$(echo "$PACKAGES" | wc -w | tr -d ' ')
dl_state_begin knowledge "$DL_LABEL" "$DL_LABEL ($PKG_COUNT package$([ "$PKG_COUNT" != "1" ] && echo s))"

# Ensure the state entry is always cleared on exit, even on Ctrl-C
# or set -e aborts. Trap reads $? so the terminal status mirrors the
# actual exit code.
_dl_on_exit() {
    local ec=$?
    if [ "$ec" -ne 0 ]; then
        dl_state_end failed || true
    else
        dl_state_end done || true
    fi
}
trap _dl_on_exit EXIT

FAIL=0
for pkg in $PACKAGES; do
    download_package "$pkg" || FAIL=1
done

if [ "$FAIL" -eq 0 ] && [ "$CRAWL_FAIL" -eq 0 ]; then
    echo ""
    echo "All downloads complete. Restart Kiwix to load them:"
    echo "  docker restart krull-kiwix"
else
    exit 1
fi
