// SPDX-License-Identifier: GPL-2.0-only
/*
 * JSON front end to the kernel's own Kconfig code.
 *
 * It is linked with the objects in scripts/kconfig of the tree being
 * configured, so it follows exactly the rules that tree's menuconfig does.
 * Requests are lines on stdin; each gets one line on stdout, prefixed with
 * "@" to tell it apart from make's output:
 *
 *   set ID VALUE   change an option; replies with every state that changed
 *   info ID        help text, dependencies, and locations
 *   save           write .config
 *   backup PATH    write to PATH, leaving unsaved changes unsaved
 *   load [PATH]    read PATH, or .config; replies like set
 *
 * HAVE_FILENAME is defined when struct menu has `filename`, not `file`.
 */
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "lkc.h"

struct node {
	struct menu *menu;
	char *value;
	int visible;
	int allowed;	/* bit 0: n, bit 1: m, bit 2: y */
};

static struct node *nodes;
static int count, room;

static void *check(void *p)
{
	if (!p) {
		fprintf(stderr, "Out of memory.\n");
		exit(1);
	}
	return p;
}

static void put_string(const char *s)
{
	putchar('"');
	for (; s && *s; s++) {
		unsigned char c = *s;

		if (c == '"' || c == '\\')
			printf("\\%c", c);
		else if (c < 0x20)
			printf("\\u%04x", c);
		else
			putchar(c);
	}
	putchar('"');
}

static void quiet(const char *s)
{
}

static const char *menu_file(struct menu *m)
{
#ifdef HAVE_FILENAME
	return m->filename;
#else
	return m->file ? m->file->name : NULL;
#endif
}

static const char *kind(struct menu *m)
{
	if (m->sym)
		return sym_is_choice(m->sym) ? "choice" : "config";
	if (m->prompt)
		return m->prompt->type == P_COMMENT ? "comment" : "menu";
	return "if";
}

static bool is_tristate(struct symbol *sym)
{
	enum symbol_type t = sym_get_type(sym);

	return t == S_BOOLEAN || t == S_TRISTATE;
}

static void put_nodes(struct menu *m, int parent)
{
	for (; m; m = m->next) {
		int id = count;

		if (count == room) {
			room = room ? room * 2 : 4096;
			nodes = check(realloc(nodes, room * sizeof(*nodes)));
		}
		nodes[count++] = (struct node){ .menu = m };
		m->data = NULL;

		printf("%s{\"parent\":%d,\"kind\":\"%s\",\"prompt\":", id ? "," : "", parent, kind(m));
		put_string(m->prompt ? m->prompt->text : NULL);
		if (m->sym && m->sym->name) {
			printf(",\"name\":");
			put_string(m->sym->name);
		}
		if (m->sym)
			printf(",\"type\":\"%s\"", sym_type_name(sym_get_type(m->sym)));
		if (m->sym && sym_is_choice_value(m->sym))
			printf(",\"radio\":true");
		if (m->prompt && m->prompt->type == P_MENU)
			printf(",\"submenu\":true");
		putchar('}');

		put_nodes(m->list, id);
		if (m == &rootmenu)
			break;
	}
}

/* Emit [id, value, visible, allowed] for each node whose state changed. */
static void put_states(void)
{
	bool first = true;

	printf("\"changed\":%s,\"states\":[", conf_get_changed() ? "true" : "false");
	for (int i = 0; i < count; i++) {
		struct node *n = &nodes[i];
		struct symbol *sym = n->menu->sym;
		const char *value = "";
		int visible, allowed = 0;

		if (sym) {
			sym_calc_value(sym);
			if (!sym_is_choice(sym))
				value = sym_get_string_value(sym);
			if (is_tristate(sym))
				allowed = (sym_tristate_within_range(sym, no) ? 1 : 0) |
					  (sym_tristate_within_range(sym, mod) ? 2 : 0) |
					  (sym_tristate_within_range(sym, yes) ? 4 : 0);
			else
				allowed = sym_is_changeable(sym) ? 7 : 0;
		}
		visible = menu_is_visible(n->menu);
		if (!value)
			value = "";
		if (n->value && !strcmp(n->value, value) && n->visible == visible && n->allowed == allowed)
			continue;
		free(n->value);
		n->value = check(strdup(value));
		n->visible = visible;
		n->allowed = allowed;
		printf("%s[%d,", first ? "" : ",", i);
		put_string(value);
		printf(",%d,%d]", visible, allowed);
		first = false;
	}
	putchar(']');
}

/* Split `e` at its top-level `op` and emit [text, value] for each part. */
static void put_terms(struct expr *e, enum expr_type op, bool only_active, bool *first)
{
	struct gstr gs;
	tristate value;

	if (!e)
		return;
	if (e->type == op) {
		put_terms(e->left.expr, op, only_active, first);
		put_terms(e->right.expr, op, only_active, first);
		return;
	}
	value = expr_calc_value(e);
	if (only_active && value == no)
		return;
	gs = str_new();
	expr_gstr_print(e, &gs);
	printf("%s[", *first ? "" : ",");
	put_string(str_get(&gs));
	printf(",\"%s\"]", value == yes ? "y" : value == mod ? "m" : "n");
	str_free(&gs);
	*first = false;
}

static void put_symbols(struct symbol *sym, enum prop_type type)
{
	struct property *p;
	bool first = true;

	for (p = sym->prop; p; p = p->next) {
		if (p->type != type || !p->expr || p->expr->type != E_SYMBOL)
			continue;
		if (!first)
			putchar(',');
		put_string(p->expr->left.sym->name);
		first = false;
	}
}

static void info(struct menu *m)
{
	struct symbol *sym = m->sym;
	bool first = true;

	printf("\"help\":");
	put_string(m->help);
	printf(",\"file\":");
	put_string(menu_file(m));
	printf(",\"line\":%d,\"depends\":[", m->lineno);
	if (m->prompt)
		put_terms(m->prompt->visible.expr, E_AND, false, &first);
	else if (sym)
		put_terms(sym->dir_dep.expr, E_AND, false, &first);
	printf("],\"selectedBy\":[");
	first = true;
	if (sym)
		put_terms(sym->rev_dep.expr, E_OR, true, &first);
	printf("],\"selects\":[");
	if (sym)
		put_symbols(sym, P_SELECT);
	printf("],\"implies\":[");
	if (sym)
		put_symbols(sym, P_IMPLY);
	putchar(']');
	if (sym) {
		struct property *range = sym_get_range_prop(sym);

		if (range && range->expr) {
			printf(",\"range\":[");
			put_string(sym_get_string_value(range->expr->left.sym));
			putchar(',');
			put_string(sym_get_string_value(range->expr->right.sym));
			putchar(']');
		}
	}
}

static bool set(struct symbol *sym, const char *value)
{
	tristate tri;

	if (!sym || sym_is_choice(sym))
		return false;
	sym_calc_value(sym);
	if (!is_tristate(sym))
		return sym_is_changeable(sym) && sym_string_within_range(sym, value) &&
		       sym_set_string_value(sym, value);

	tri = *value == 'y' ? yes : *value == 'm' ? mod : no;
	if (sym_is_choice_value(sym)) {
		/* How to pick a member varies by version; toggling works in all. */
		if (tri != yes || sym->visible == no)
			return false;
		if (sym_get_tristate_value(sym) != yes)
			sym_toggle_tristate_value(sym);
		return true;
	}
	return sym_tristate_within_range(sym, tri) && sym_set_tristate_value(sym, tri);
}

static void fail(const char *message)
{
	printf("\"error\":");
	put_string(message);
}

static void handle(char *line)
{
	char *arg = strchr(line, ' ');
	char *value = NULL;
	struct menu *m = NULL;

	if (arg)
		*arg++ = '\0';
	if (!strcmp(line, "set") || !strcmp(line, "info")) {
		long id = arg ? strtol(arg, &value, 10) : -1;

		if (id < 0 || id >= count) {
			fail("No such option.");
			return;
		}
		if (*value == ' ')
			value++;
		m = nodes[id].menu;
	}

	if (!strcmp(line, "set")) {
		if (set(m->sym, value))
			put_states();
		else
			fail("That value is not allowed here.");
	} else if (!strcmp(line, "info")) {
		info(m);
	} else if (!strcmp(line, "save")) {
		if (conf_write(NULL))
			fail("Could not write .config.");
		else
			put_states();
	} else if (!strcmp(line, "backup") && arg) {
		bool changed = conf_get_changed();

		if (conf_write(arg))
			fail("Could not write the backup.");
		else
			printf("\"ok\":true");
		conf_set_changed(changed);
	} else if (!strcmp(line, "load")) {
		if (conf_read(arg)) {
			fail("Could not read the configuration.");
		} else {
			sym_clear_all_valid();
			put_states();
		}
	} else {
		fail("Unknown request.");
	}
}

int main(int argc, char **argv)
{
	char *line = NULL;
	size_t size = 0;
	ssize_t len;

	/* make may add options such as -s before the Kconfig file. */
	conf_set_message_callback(quiet);
	conf_parse(argv[argc - 1]);
	conf_read(NULL);

	printf("@{\"nodes\":[");
	put_nodes(&rootmenu, -1);
	printf("],");
	put_states();
	printf("}\n");
	fflush(stdout);

	while ((len = getline(&line, &size, stdin)) > 0) {
		if (line[len - 1] == '\n')
			line[len - 1] = '\0';
		printf("@{");
		handle(line);
		printf("}\n");
		fflush(stdout);
	}
	return 0;
}
